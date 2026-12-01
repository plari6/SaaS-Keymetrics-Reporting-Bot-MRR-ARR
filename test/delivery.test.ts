// Insights (rules + grounded AI), Slack formatting/delivery/signatures, CSV.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLLMRouter } from '../src/ai/index.js';
import { customersCsv } from '../src/format/csv.ts';
import { formatMarkdown } from '../src/format/markdown.ts';
import { formatSlack, slackEscape } from '../src/format/slack.ts';
import { formatText } from '../src/format/text.ts';
import { extractNumbers, factsFor, generateInsights, ruleInsights, ungroundedNumbers } from '../src/insights.ts';
import { FxConverter } from '../src/money.ts';
import { buildReport, type Report } from '../src/report.ts';
import { broadcast, postToSlack, redactWebhook, signSlackRequest, verifySlackSignature } from '../src/slack.ts';
import { generateDemoBundle } from '../src/sources/demo.ts';
import { buildDataset } from '../src/sources/stripe.ts';
import { resolvePeriod } from '../src/time.ts';
import { fakeFetch, NOW } from './helpers.ts';

function demoReport(): Report {
  const ds = buildDataset(generateDemoBundle({ now: NOW }), { currency: 'usd', fx: new FxConverter('usd', { eur: 1.08 }), now: NOW, history: 'invoices' });
  return buildReport(ds, resolvePeriod('month', NOW, 'UTC'), { now: NOW, client: 'Acme <script>' });
}

const fakeRouter = (replies: string[]) => {
  const calls: string[] = [];
  const providers = {
    p1: { configured: true, complete: async () => ({ text: replies[0]! }) },
    p2: { configured: true, complete: async () => ({ text: replies[1] ?? replies[0]! }) },
  };
  const router = createLLMRouter({
    chain: [{ provider: 'p1', model: 'a' }, { provider: 'p2', model: 'b' }],
    providers,
    onEvent: (e) => { if (e.target) calls.push(`${e.type}:${e.target}`); },
  });
  return { router, calls };
};

describe('insights', () => {
  it('rule insights describe growth, churn and risk', () => {
    const r = demoReport();
    const i = ruleInsights(r);
    assert.equal(i.source, 'rules');
    assert.match(i.headline, /MRR (grew|fell)/);
    assert.ok(i.bullets.some((b) => /past due/.test(b)));
    assert.ok(i.bullets.length >= 3 && i.bullets.length <= 6);
  });

  it('extracts and grounds numbers', () => {
    assert.deepEqual(extractNumbers('MRR $24,048.50 up 9.5% with 12.3k ARR and 2M'), [24048.5, 9.5, 12300, 2_000_000]);
    const facts = { mrr: 24048.5, growthPct: 9.5, arr: 288582 };
    assert.deepEqual(ungroundedNumbers('MRR $24,049 (+9.5%), ARR $288.6k, top 3 customers in 2026', facts), []);
    assert.deepEqual(ungroundedNumbers('MRR rose 14.2% to $30,000', facts), [14.2, 30000]);
  });

  it('accepts a grounded AI summary and skips a model that invents numbers', async () => {
    const r = demoReport();
    const f = factsFor(r) as { mrr: number; newCustomers: number };
    const invented = JSON.stringify({ headline: 'MRR jumped 37.4% to a record $99,999.', bullets: ['Churn fell to 0.1%.', 'Great month.'] });
    const grounded = JSON.stringify({ headline: `MRR reached $${f.mrr.toLocaleString('en-US')}.`, bullets: [`${f.newCustomers} new customers joined.`, 'Recover the past-due payments this week.'] });
    const { router, calls } = fakeRouter([invented, grounded]);
    const i = await generateInsights(r, router);
    assert.equal(i.source, 'ai');
    assert.equal(i.model, 'p2:b');
    assert.ok(calls.includes('failure:p1:a'));
  });

  it('falls back to rules when every model fails', async () => {
    const { router } = fakeRouter(['not json', '{"headline": "x"}']);
    const logs: string[] = [];
    const i = await generateInsights(demoReport(), router, (m) => logs.push(m));
    assert.equal(i.source, 'rules');
    assert.match(logs.join(), /rule-based/);
  });
});

describe('formats', () => {
  it('builds a valid Slack Block Kit message with escaped text', () => {
    const r = demoReport();
    r.insights = ruleInsights(r);
    const msg = formatSlack(r);
    assert.ok(msg.blocks.length <= 50);
    const fields = msg.blocks.find((b) => Array.isArray(b.fields)) as { fields: unknown[] };
    assert.ok(fields.fields.length <= 10);
    const header = msg.blocks[0] as { text: { text: string } };
    assert.ok(header.text.text.length <= 150);
    for (const b of msg.blocks) {
      const t = (b as { text?: { text: string } }).text?.text;
      if (t) assert.ok(t.length <= 3000);
    }
    assert.match(JSON.stringify(msg), /dashboard\.stripe\.com|MRR movements/);
    assert.equal(slackEscape('<a&b>'), '&lt;a&amp;b&gt;');
    assert.ok(msg.text.length > 10);
  });

  it('renders text, markdown and CSV (with formula injection guard)', () => {
    const r = demoReport();
    assert.match(formatText(r), /MRR movements/);
    assert.match(formatMarkdown(r), /\| MRR \|/);
    r.rows[0] = { ...r.rows[0]!, name: '=HYPERLINK("x")' };
    const csv = customersCsv(r);
    assert.match(csv.split('\r\n')[1]!, /^[^,]+,"'=HYPERLINK\(""x""\)"/);
  });
});

describe('Slack delivery', () => {
  const url = 'https://hooks.slack.com/services/T1/B1/topsecret';

  it('retries 429 with Retry-After and 5xx', async () => {
    const slept: number[] = [];
    const fake = fakeFetch({ slackStatuses: [{ status: 429, headers: { 'retry-after': '2' } }, { status: 503 }] });
    await postToSlack(url, { text: 'hi' }, { fetchImpl: fake.fetch, sleep: async (ms) => void slept.push(ms) });
    assert.equal(fake.slack.length, 3);
    assert.deepEqual(slept, [2000, 2000]);
  });

  it('falls back to plain text when Slack rejects blocks, and explains dead webhooks', async () => {
    const fake = fakeFetch({ slackStatuses: [{ status: 400, body: 'invalid_blocks' }] });
    await postToSlack(url, { text: 'numbers', blocks: [{ type: 'bogus' }] }, { fetchImpl: fake.fetch, sleep: async () => {} });
    assert.equal(fake.slack.length, 2);
    assert.equal(fake.slack[1]!.body.blocks, undefined);
    const dead = fakeFetch({ slackStatuses: [{ status: 404, body: 'no_service' }] });
    await assert.rejects(postToSlack(url, { text: 'x' }, { fetchImpl: dead.fetch }), (e: Error) => /revoked/.test(e.message) && !e.message.includes('topsecret'));
  });

  it('broadcast succeeds when at least one webhook works', async () => {
    const fake = fakeFetch({ slackStatuses: [{ status: 404, body: 'no_service' }] });
    const res = await broadcast([url, 'https://hooks.slack.com/services/T2/B2/other'], { text: 'x', blocks: [] }, { fetchImpl: fake.fetch, sleep: async () => {} });
    assert.equal(res.delivered, 1);
    assert.equal(res.failed.length, 1);
    assert.equal(redactWebhook(url), 'https://hooks.slack.com/services/T1/B1/***');
  });

  it('verifies Slack request signatures (rotation, replay window, tampering)', () => {
    const body = 'command=%2Fmrr&text=mtd';
    const { timestamp, signature } = signSlackRequest('new-secret', body, NOW);
    assert.deepEqual(verifySlackSignature(['old-secret', 'new-secret'], timestamp, signature, body, NOW), { ok: true });
    assert.equal(verifySlackSignature(['new-secret'], timestamp, signature, `${body}x`, NOW).ok, false);
    assert.equal(verifySlackSignature(['new-secret'], timestamp, signature, body, NOW + 10 * 60_000).ok, false);
    assert.equal(verifySlackSignature([], timestamp, signature, body, NOW).ok, false);
  });
});
