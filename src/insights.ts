// "What does this mean and what should I do?" — rule-based insights (always available) and an optional
// AI summary through the multi-model fallback router. AI text is only accepted when every number in it
// exists in the computed facts; otherwise the next model is tried, and finally the rules are used.
import { z } from 'zod';
import type { LLMRouter } from './ai/index.js';
import { formatMoney, formatPct, round2 } from './money.ts';
import type { Insights, Report } from './report.ts';

const BENCH = { churnGood: 0.02, churnHigh: 0.05, quickGreat: 4, nrrGreat: 1.0 };

export function ruleInsights(r: Report): Insights {
  const c = r.current;
  const money = (n: number, sign = false) => formatMoney(n, r.currency, { sign });
  const bullets: string[] = [];
  const up = c.closingMrr >= c.openingMrr;
  const so = r.inProgress ? ' so far' : '';

  const headline = c.openingMrr > 0
    ? `MRR ${up ? 'grew' : 'fell'} ${formatPct(Math.abs(c.growthRate ?? 0))}${so} to ${money(c.closingMrr)} (${money(c.netNewMrr, true)} net new), ARR ${money(c.arr)}.`
    : `MRR is ${money(c.closingMrr)} (ARR ${money(c.arr)}) from ${c.closingCustomers} paying customers.`;

  const m = c.movements;
  const gains = [
    ['new customers', m.new.mrr, m.new.customers],
    ['expansion', m.expansion.mrr, m.expansion.customers],
    ['reactivations', m.reactivation.mrr, m.reactivation.customers],
  ] as const;
  const topGain = [...gains].sort((a, b) => b[1] - a[1])[0]!;
  if (topGain[1] > 0) bullets.push(`Biggest growth driver: ${topGain[0]} (${money(topGain[1], true)} from ${topGain[2]} customer${topGain[2] === 1 ? '' : 's'}).`);

  if (c.customerChurnRate != null && c.openingCustomers > 0) {
    const rate = c.customerChurnRate;
    const verdict = rate <= BENCH.churnGood ? 'healthy' : rate >= BENCH.churnHigh ? 'high — fix this before buying more growth' : 'watch it';
    bullets.push(`Customer churn ${formatPct(rate)} (${c.churnedCustomers} of ${c.openingCustomers}) — ${verdict}; ${money(m.churn.mrr)} MRR lost.`);
  }
  if (c.netMrrChurnRate != null && c.netMrrChurnRate < 0) {
    bullets.push(`Negative net MRR churn (${formatPct(c.netMrrChurnRate)}): expansion from existing customers beat everything that churned.`);
  } else if (c.nrr != null && c.nrr >= BENCH.nrrGreat) {
    bullets.push(`Net revenue retention ${formatPct(c.nrr)}: existing customers are growing.`);
  }
  if (c.quickRatio != null) {
    const qr = round2(c.quickRatio);
    if (qr < 1) bullets.push(`Quick ratio ${qr}: you lost more MRR than you added — retention is the priority.`);
    else if (qr >= BENCH.quickGreat) bullets.push(`Quick ratio ${qr}: efficient growth (4+ is best in class).`);
  }
  const top = r.churnReasons[0];
  if (top && top.customers > 0) bullets.push(`Top churn reason: ${top.reason} (${top.customers} customer${top.customers === 1 ? '' : 's'}, ${money(top.mrr)}).`);
  if (r.atRisk.pastDue.count) bullets.push(`${money(r.atRisk.pastDue.mrr)} MRR is past due across ${r.atRisk.pastDue.count} customer${r.atRisk.pastDue.count === 1 ? '' : 's'} — recover these payments before Stripe cancels them.`);
  if (r.atRisk.scheduled.count) bullets.push(`${money(r.atRisk.scheduled.mrr)} MRR is scheduled to cancel (${r.atRisk.scheduled.count} customer${r.atRisk.scheduled.count === 1 ? '' : 's'}) — reach out while they can still be saved.`);
  const biggest = r.planMix.length && c.closingMrr > 0 ? r.rows[0] : undefined;
  if (biggest && c.closingMrr > 0 && biggest.closingMrr / c.closingMrr >= 0.2 && c.closingCustomers > 3) {
    bullets.push(`Concentration risk: ${biggest.name} is ${formatPct(biggest.closingMrr / c.closingMrr)} of MRR.`);
  }
  if (r.atRisk.trials.endingSoon) bullets.push(`${r.atRisk.trials.endingSoon} trial${r.atRisk.trials.endingSoon === 1 ? '' : 's'} end in the next 7 days — a good week for onboarding calls.`);
  return { headline, bullets: bullets.slice(0, 6), source: 'rules' };
}

/** Compact, pre-computed facts for the model (percentages already x100, rounded). */
export function factsFor(r: Report): Record<string, unknown> {
  const c = r.current;
  const p = (v: number | null) => (v == null ? null : round2(v * 100));
  return {
    period: r.period.label,
    inProgress: r.inProgress,
    currency: r.currency.toUpperCase(),
    mrr: c.closingMrr,
    previousMrr: c.openingMrr,
    arr: c.arr,
    growthPct: p(c.growthRate),
    netNewMrr: c.netNewMrr,
    newMrr: c.movements.new.mrr,
    newCustomers: c.movements.new.customers,
    expansionMrr: c.movements.expansion.mrr,
    expansionCustomers: c.movements.expansion.customers,
    reactivationMrr: c.movements.reactivation.mrr,
    contractionMrr: c.movements.contraction.mrr,
    churnedMrr: c.movements.churn.mrr,
    churnedCustomers: c.churnedCustomers,
    payingCustomers: c.closingCustomers,
    customersAtStart: c.openingCustomers,
    arpu: c.arpu,
    customerChurnPct: p(c.customerChurnRate),
    grossMrrChurnPct: p(c.grossMrrChurnRate),
    netMrrChurnPct: p(c.netMrrChurnRate),
    nrrPct: p(c.nrr),
    grrPct: p(c.grr),
    quickRatio: c.quickRatio == null ? null : round2(c.quickRatio),
    ltv: r.ltv,
    previousPeriodNetNewMrr: r.previous.netNewMrr,
    previousPeriodChurnPct: p(r.previous.customerChurnRate),
    pastDueMrr: r.atRisk.pastDue.mrr,
    pastDueCustomers: r.atRisk.pastDue.count,
    scheduledCancelMrr: r.atRisk.scheduled.mrr,
    scheduledCancelCustomers: r.atRisk.scheduled.count,
    trials: r.atRisk.trials.count,
    trialsEndingIn7Days: r.atRisk.trials.endingSoon,
    topWins: r.topWins.slice(0, 3).map((w) => ({ customer: w.name, type: w.type, mrrChange: w.delta })),
    topLosses: r.topLosses.slice(0, 3).map((w) => ({ customer: w.name, type: w.type, mrrChange: w.delta })),
    churnReasons: r.churnReasons.slice(0, 3).map((x) => ({ reason: x.reason, customers: x.customers, mrr: x.mrr })),
    planMix: r.planMix.slice(0, 4).map((x) => ({ plan: x.plan, mrr: x.mrr, sharePct: round2(x.share * 100) })),
    mrrLast6Months: r.trend.slice(-6).map((t) => ({ month: t.label, mrr: t.mrr })),
  };
}

function collectNumbers(v: unknown, out: number[]): void {
  if (typeof v === 'number' && Number.isFinite(v)) out.push(Math.abs(v));
  else if (Array.isArray(v)) v.forEach((x) => collectNumbers(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => collectNumbers(x, out));
  else if (typeof v === 'string') for (const n of extractNumbers(v)) out.push(n);
}

/** Numbers written in prose: 1,234.5 / $12.3k / 4.5% / 2M. */
export function extractNumbers(text: string): number[] {
  const out: number[] = [];
  const re = /(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*([kKmM])?(?![\w])/g;
  for (const m of text.matchAll(re)) {
    let n = Number(m[1]!.replace(/,/g, '') + (m[2] ?? ''));
    const suffix = m[3]?.toLowerCase();
    if (suffix === 'k') n *= 1_000;
    if (suffix === 'm') n *= 1_000_000;
    out.push(n);
  }
  return out;
}

/** Every number in `text` must be close to a fact (small counts like "3 months" or "top 5" are allowed). */
export function ungroundedNumbers(text: string, facts: Record<string, unknown>): number[] {
  const known: number[] = [];
  collectNumbers(facts, known);
  return extractNumbers(text).filter((n) => {
    if (Number.isInteger(n) && n <= 12) return false;
    if (n >= 1900 && n <= 2100 && Number.isInteger(n)) return false; // years
    return !known.some((k) => {
      const tol = Math.max(0.051, Math.abs(k) * 0.011);
      // compact forms like "$12.3k" are rounded: allow the rounding of the shown digits
      return Math.abs(n - k) <= tol || (n >= 1000 && Math.abs(n - k) <= n * 0.051);
    });
  });
}

const InsightSchema = z.object({
  headline: z.string().min(10).max(300),
  bullets: z.array(z.string().min(5).max(320)).min(2).max(6),
});

const SYSTEM = `You are a SaaS CFO writing the metrics summary a founder reads in Slack.
Use ONLY the numbers in the JSON facts. Never compute new numbers (no new sums, differences or percentages).
Write a one-sentence headline and 3-5 short bullets. Each bullet says what happened and, when useful, one concrete action
(e.g. who to call, which payments to recover, which plan to push). Plain words, no hype, no emojis.
Benchmarks you may use: monthly customer churn under 2% is healthy and over 5% is high; NRR over 100% is strong; quick ratio over 4 is excellent, under 1 means shrinking.
Reply with JSON only: {"headline": string, "bullets": string[]}`;

export async function aiInsights(r: Report, ai: LLMRouter, opts: { timeoutMs?: number } = {}): Promise<Insights> {
  const facts = factsFor(r);
  const res = await ai.generate({
    system: SYSTEM,
    messages: [{ role: 'user', content: `Facts:\n${JSON.stringify(facts)}` }],
    json: true,
    temperature: 0.3,
    maxTokens: 1500,
    totalBudgetMs: opts.timeoutMs,
    parse: (text: string) => {
      const data = InsightSchema.parse(JSON.parse(text.replace(/^\s*```(?:json)?|```\s*$/g, '')));
      const bad = ungroundedNumbers([data.headline, ...data.bullets].join('\n'), facts);
      if (bad.length) throw new Error(`ungrounded numbers in AI summary: ${bad.slice(0, 5).join(', ')}`);
      return data;
    },
  });
  return { headline: res.data.headline, bullets: res.data.bullets, source: 'ai', model: res.target };
}

/** AI summary when available, rules otherwise. Never throws. */
export async function generateInsights(
  r: Report,
  ai: LLMRouter | null,
  log: (msg: string) => void = () => {},
): Promise<Insights> {
  if (ai && ai.enabledCount > 0) {
    try {
      return await aiInsights(r, ai);
    } catch (err) {
      const attempts = (err as { attempts?: { target: string; kind?: string }[] }).attempts ?? [];
      log(`AI summary unavailable (${attempts.map((a) => `${a.target}:${a.kind}`).join(', ') || (err as Error).message}); using rule-based insights.`);
    }
  }
  return ruleInsights(r);
}
