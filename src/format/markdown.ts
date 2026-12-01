// Markdown report (email, Notion, client portals, GitHub).
import { formatMoney, formatPct } from '../money.ts';
import { MOVEMENT_TYPES } from '../metrics.ts';
import type { Report } from '../report.ts';
import { MOVEMENT_LABEL, moneyDelta, periodTitle, rateDelta, ratio, shortDate, sparkline } from './common.ts';

const esc = (s: string) => s.replace(/\|/g, '\\|');

export function formatMarkdown(r: Report): string {
  const c = r.current;
  const p = r.previous;
  const $ = (n: number, sign = false) => formatMoney(n, r.currency, { sign });
  const L: string[] = [];
  L.push(`# SaaS metrics — ${periodTitle(r)}`, '');
  if (r.insights) {
    L.push(`**${r.insights.headline}**`, '');
    for (const b of r.insights.bullets) L.push(`- ${b}`);
    L.push('');
  }
  L.push('| Metric | Value | vs previous period |', '|---|---:|---|');
  L.push(`| MRR | ${$(c.closingMrr)} | ${moneyDelta(c.closingMrr, c.openingMrr, r.currency)} |`);
  L.push(`| ARR | ${$(c.arr)} | |`);
  L.push(`| Net new MRR | ${$(c.netNewMrr, true)} | previous ${$(p.netNewMrr, true)} |`);
  L.push(`| Paying customers | ${c.closingCustomers} | ${c.closingCustomers - c.openingCustomers >= 0 ? '+' : ''}${c.closingCustomers - c.openingCustomers} |`);
  L.push(`| ARPU | ${$(c.arpu)} | ${moneyDelta(c.arpu, p.arpu, r.currency)} |`);
  L.push(`| Customer churn | ${formatPct(c.customerChurnRate)} | ${rateDelta(c.customerChurnRate, p.customerChurnRate)} |`);
  L.push(`| Gross MRR churn | ${formatPct(c.grossMrrChurnRate)} | ${rateDelta(c.grossMrrChurnRate, p.grossMrrChurnRate)} |`);
  L.push(`| Net MRR churn | ${formatPct(c.netMrrChurnRate)} | |`);
  L.push(`| NRR / GRR | ${formatPct(c.nrr)} / ${formatPct(c.grr)} | |`);
  L.push(`| Quick ratio | ${ratio(c.quickRatio)} | |`);
  if (r.ltv != null) L.push(`| LTV (est.) | ${$(r.ltv)} | ARPU / ${formatPct(r.avgMonthlyChurn3m)} avg monthly churn |`);
  L.push('', '## MRR movements', '', '| | MRR | Customers |', '|---|---:|---:|');
  L.push(`| Opening | ${$(c.openingMrr)} | ${c.openingCustomers} |`);
  for (const t of MOVEMENT_TYPES) {
    const m = c.movements[t];
    L.push(`| ${MOVEMENT_LABEL[t]} | ${$(t === 'churn' || t === 'contraction' ? -m.mrr : m.mrr, true)} | ${m.customers} |`);
  }
  L.push(`| **Closing** | **${$(c.closingMrr)}** | **${c.closingCustomers}** |`, '');
  const a = r.atRisk;
  L.push('## At risk', '');
  L.push(`- Past due: **${$(a.pastDue.mrr)}** (${a.pastDue.count})`);
  for (const i of a.pastDue.items) L.push(`  - ${esc(i.name)} — ${$(i.mrr)} (${esc(i.plan)})`);
  L.push(`- Scheduled to cancel: **${$(a.scheduled.mrr)}** (${a.scheduled.count})`);
  for (const i of a.scheduled.items) L.push(`  - ${esc(i.name)} — ${$(i.mrr)}${i.date ? ` on ${shortDate(i.date, r.period.tz)}` : ''}`);
  L.push(`- Trials: ${a.trials.count} (${$(a.trials.potentialMrr)} potential MRR, ${a.trials.endingSoon} ending in 7 days)`, '');
  if (r.topWins.length || r.topLosses.length) {
    L.push('## Top movers', '', '| Customer | Movement | MRR change | Plan |', '|---|---|---:|---|');
    for (const m of [...r.topWins, ...r.topLosses]) L.push(`| ${esc(m.name)} | ${MOVEMENT_LABEL[m.type]} | ${$(m.delta, true)} | ${esc(m.plan)} |`);
    L.push('');
  }
  if (r.churnReasons.length) {
    L.push('## Why customers left', '');
    for (const x of r.churnReasons) L.push(`- ${x.reason}: ${x.customers} (${$(x.mrr)})`);
    L.push('');
  }
  if (r.planMix.length) {
    L.push('## MRR by plan', '', '| Plan | MRR | Share | Customers |', '|---|---:|---:|---:|');
    for (const x of r.planMix) L.push(`| ${esc(x.plan)} | ${$(x.mrr)} | ${formatPct(x.share)} | ${x.customers} |`);
    L.push('');
  }
  L.push(`## MRR trend ${sparkline(r.trend.map((t) => t.mrr))}`, '', '| Month | MRR | Net new | Customers | Churn |', '|---|---:|---:|---:|---:|');
  for (const t of r.trend) L.push(`| ${t.label}${t.partial ? ' *' : ''} | ${$(t.mrr)} | ${$(t.netNewMrr, true)} | ${t.customers} | ${formatPct(t.customerChurnRate)} |`);
  L.push('');
  if (r.warnings.length) L.push('> ' + r.warnings.join('\n> '), '');
  L.push(`_Source: ${r.source}, ${r.currency.toUpperCase()}. Generated ${new Date(r.generatedAt).toISOString()}._`);
  return L.join('\n');
}
