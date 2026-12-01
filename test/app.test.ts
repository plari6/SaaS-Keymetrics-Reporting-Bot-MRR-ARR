// End to end: fake Stripe API (serving demo data) -> report -> Slack; exactly-once scheduling; HTTP server;
// Slack slash command; CLI.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { startScheduler } from '../src/scheduler.ts';
import { createServer } from '../src/server.ts';
import { signSlackRequest } from '../src/slack.ts';
import { generateDemoBundle } from '../src/sources/demo.ts';
import { Store } from '../src/store.ts';
import { appConfig, clientConfig, fakeFetch, NOW } from './helpers.ts';

const bundle = generateDemoBundle({ now: NOW });

function setup(over: { slackStatuses?: { status: number; body?: string }[] } = {}) {
  const fake = fakeFetch({ bundle, slackStatuses: over.slackStatuses });
  const store = new Store(':memory:');
  const logs: string[] = [];
  const app = createApp({ config: appConfig(), fetchImpl: fake.fetch, now: () => NOW, store, ai: null, log: (m) => logs.push(m), sleep: async () => {} });
  return { app, fake, store, logs };
}

describe('app', () => {
  it('builds a report from the Stripe API and caches the data', async () => {
    const { app, fake } = setup();
    const r = await app.buildClientReport(app.config.clients[0]!, { period: 'month' });
    assert.equal(r.period.key, '2026-11');
    assert.equal(r.source, 'stripe:subscriptions');
    assert.ok(r.current.closingMrr > 10_000);
    assert.equal(r.insights?.source, 'rules');
    const calls = fake.stripeCalls.length;
    await app.buildClientReport(app.config.clients[0]!, { period: 'mtd' });
    assert.equal(fake.stripeCalls.length, calls, 'second report uses the cache');
  });

  it('sends a scheduled report exactly once, and retries after a failure', async () => {
    const { app, fake, store } = setup({ slackStatuses: [{ status: 500 }, { status: 500 }, { status: 500 }, { status: 500 }] });
    const client = app.config.clients[0]!;
    const failed = await app.runScheduled(client, 'monthly');
    assert.equal(failed.status, 'failed');
    const ok = await app.runScheduled(client, 'monthly');
    assert.equal(ok.status, 'sent');
    const again = await app.runScheduled(client, 'monthly');
    assert.equal(again.status, 'skipped');
    const forced = await app.runScheduled(client, 'monthly', { force: true });
    assert.equal(forced.status, 'sent');
    assert.equal(fake.slack.length, 4 + 2);
    const row = store.history(10)[0]!;
    assert.equal(row.period_key, '2026-11');
    assert.equal(row.status, 'sent');
    assert.ok(row.mrr > 10_000);
  });

  it('claims are atomic across processes', () => {
    const store = new Store(':memory:');
    assert.equal(store.claim('acme', '2026-11', 'monthly', NOW), true);
    assert.equal(store.claim('acme', '2026-11', 'monthly', NOW + 1000), false, 'in flight elsewhere');
    assert.equal(store.claim('acme', '2026-11', 'monthly', NOW + 11 * 60_000), true, 'stale claim is retaken');
  });

  it('reports a missing webhook instead of failing silently', async () => {
    const fake = fakeFetch({ bundle });
    const app = createApp({ config: appConfig({}, [clientConfig({ slackWebhooks: [] })]), fetchImpl: fake.fetch, now: () => NOW, store: new Store(':memory:'), ai: null, log: () => {} });
    const out = await app.runScheduled(app.config.clients[0]!, 'monthly');
    assert.equal(out.status, 'no-webhook');
  });

  it('catches up a missed monthly report after downtime (but not on a fresh install)', async () => {
    const { app, fake, store } = setup();
    let sched = startScheduler(app, { retryDelaysMs: [] });
    sched.stop();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(fake.slack.length, 0, 'fresh install: no surprise report');
    store.finish('default', '2026-10', 'monthly', 'sent', null, null, NOW - 30 * 86_400_000);
    sched = startScheduler(app, { retryDelaysMs: [] });
    sched.stop();
    for (let i = 0; i < 50 && fake.slack.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(fake.slack.length, 1);
    assert.equal(store.history(5).find((r) => r.period_key === '2026-11')?.status, 'sent');
  });
});

describe('HTTP server', () => {
  const { app, fake } = setup();
  const background: Promise<unknown>[] = [];
  const http = createServer(app, { fetchImpl: fake.fetch, onBackground: (p) => background.push(p) }).listen(0);
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  after(() => http.close());

  it('health and API auth', async () => {
    const h = await fetch(`${base}/health`).then((r) => r.json());
    assert.equal(h.ok, true);
    assert.equal((await fetch(`${base}/api/report`)).status, 401);
    const md = await fetch(`${base}/api/report?format=md&period=2026-10`, { headers: { authorization: 'Bearer test-token' } });
    assert.equal(md.status, 200);
    assert.match(await md.text(), /October 2026/);
    const bad = await fetch(`${base}/api/report?period=drop-table`, { headers: { authorization: 'Bearer test-token' } });
    assert.equal(bad.status, 400);
    const json = await fetch(`${base}/api/report`, { headers: { authorization: 'Bearer test-token' } }).then((r) => r.json());
    assert.equal(json.rows, undefined);
    assert.ok(json.current.closingMrr > 0);
  });

  it('answers the /mrr slash command via response_url after a signed request', async () => {
    const body = new URLSearchParams({ command: '/mrr', text: 'mtd public', team_id: 'T1', channel_id: 'C1', response_url: 'https://hooks.slack.com/commands/T1/123/abc' }).toString();
    const unsigned = await fetch(`${base}/slack/commands`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
    assert.equal(unsigned.status, 401);
    const { timestamp, signature } = signSlackRequest('slack-secret', body);
    const res = await fetch(`${base}/slack/commands`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature },
      body,
    });
    assert.equal(res.status, 200);
    assert.match((await res.json()).text, /Crunching/);
    await Promise.all(background);
    const posted = fake.slack.at(-1)!;
    assert.match(posted.url, /commands/);
    assert.equal(posted.body.response_type, 'in_channel');
    assert.ok(Array.isArray(posted.body.blocks));
  });
});

describe('config and CLI', () => {
  it('loads multi-client config with env references', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(path.join(tmpdir(), 'saasmetrics-'));
    const file = path.join(dir, 'clients.json');
    writeFileSync(file, JSON.stringify([
      { name: 'Acme', stripeKey: 'env:ACME_KEY', slackWebhook: 'env:ACME_SLACK', currency: 'EUR', timezone: 'Europe/Berlin', history: 'invoices' },
      { name: 'Beta', stripeKey: 'sk_test_beta', schedules: { weekly: null } },
    ]));
    const cfg = loadConfig({ CLIENTS_FILE: file, ACME_KEY: 'sk_test_acme', ACME_SLACK: 'https://hooks.slack.com/services/A/B/C', REPORT_TZ: 'America/New_York' });
    assert.equal(cfg.clients.length, 2);
    assert.equal(cfg.clients[0]!.stripeKey, 'sk_test_acme');
    assert.equal(cfg.clients[0]!.currency, 'eur');
    assert.equal(cfg.clients[1]!.timezone, 'America/New_York');
    assert.equal(cfg.clients[1]!.schedules.weekly, null);
    assert.throws(() => loadConfig({ CLIENTS_FILE: file }), /ACME_KEY/);
    assert.throws(() => loadConfig({ REPORT_TZ: 'Mars/Base' }), /timezone/);
  });

  it('runs the demo from the command line', () => {
    const root = path.resolve(import.meta.dirname, '..');
    const res = spawnSync(process.execPath, [path.join(root, 'bin', 'saasmetrics.ts'), 'demo', '--format', 'json'], {
      cwd: root,
      env: { ...process.env, SAASMETRICS_SKIP_DOTENV: '1', CLIENTS_FILE: 'none.json', DATA_DIR: path.join(root, 'data-test') },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    const r = JSON.parse(res.stdout);
    assert.ok(r.current.closingMrr > 0);
    assert.equal(r.insights.source, 'rules');
  });
});
