// Terminal report.
import { formatMoney, formatPct } from '../money.ts';
import { MOVEMENT_TYPES } from '../metrics.ts';
import type { Report } from '../report.ts';
import { MOVEMENT_LABEL, moneyDelta, periodTitle, rateDelta, ratio, shortDate, sparkline } from './common.ts';

export function formatText(r: Report, opts: { color?: boolean } = {}): string {
  const c = r.current;
  const p = r.previous;
  const cur = r.currency;
  const $ = (n: number, sign = false) => formatMoney(n, cur, { sign });
  const bold = (s: string) => (opts.color ? `\x1b[1m${s}\x1b[0m` : s);
  const dim = (s: string) => (opts.color ? `\x1b[2m${s}\x1b[0m` : s);
  const row = (label: string, value: string, note = '') => `  ${label.padEnd(30)}${value.padStart(12)}  ${dim(note)}`;
  const L: string[] = [];

  L.push(bold(`SaaS metrics — ${periodTitle(r)}`));
  L.push(dim(`  source ${r.source}${r.livemode === false ? ' (TEST MODE)' : ''} · ${cur.toUpperCase()} · generated ${new Date(r.generatedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`));
  L.push('');
  L.push(bold('Revenue'));
  L.push(row('MRR', $(c.closingMrr), moneyDelta(c.closingMrr, c.openingMrr, cur)));
  L.push(row('ARR', $(c.arr)));
  L.push(row('Net new MRR', $(c.netNewMrr, true), `previous period ${$(p.netNewMrr, true)}`));
  L.push(row('Paying customers', String(c.closingCustomers), `${c.closingCustomers - c.openingCustomers >= 0 ? '+' : ''}${c.closingCustomers - c.openingCustomers}`));
  L.push(row('ARPU', $(c.arpu), moneyDelta(c.arpu, p.arpu, cur)));
  if (r.ltv != null) L.push(row('LTV (est.)', $(r.ltv), `ARPU${r.grossMargin < 1 ? ` x ${formatPct(r.grossMargin, { digits: 0 })} margin` : ''} / ${formatPct(r.avgMonthlyChurn3m)} avg monthly churn`));
  L.push('');
  L.push(bold('MRR movements'));
  L.push(row('Opening MRR', $(c.openingMrr), `${c.openingCustomers} customers`));
  for (const t of MOVEMENT_TYPES) {
    const m = c.movements[t];
    const negative = t === 'churn' || t === 'contraction';
    L.push(row(`  ${MOVEMENT_LABEL[t]}`, $(negative ? -m.mrr : m.mrr, true), m.customers ? `${m.customers} customer${m.customers === 1 ? '' : 's'}` : ''));
  }
  L.push(row('Closing MRR', $(c.closingMrr), `${c.closingCustomers} customers`));
  L.push('');
  L.push(bold('Churn & retention'));
  L.push(row('Customer churn', formatPct(c.customerChurnRate), `${c.churnedCustomers} lost · ${rateDelta(c.customerChurnRate, p.customerChurnRate)}`));
  L.push(row('Gross MRR churn', formatPct(c.grossMrrChurnRate), rateDelta(c.grossMrrChurnRate, p.grossMrrChurnRate)));
  L.push(row('Net MRR churn', formatPct(c.netMrrChurnRate), c.netMrrChurnRate != null && c.netMrrChurnRate < 0 ? 'negative churn!' : ''));
  L.push(row('Net revenue retention', formatPct(c.nrr)));
  L.push(row('Gross revenue retention', formatPct(c.grr)));
  L.push(row('Quick ratio', ratio(c.quickRatio), '(new+expansion+reactivation) / (churn+contraction)'));
  L.push('');

  const a = r.atRisk;
  L.push(bold('At risk (now)'));
  L.push(row('Past due', $(a.pastDue.mrr), `${a.pastDue.count} subscription(s)`));
  L.push(row('Scheduled to cancel', $(a.scheduled.mrr), `${a.scheduled.count} subscription(s)`));
  L.push(row('Trials', String(a.trials.count), `${$(a.trials.potentialMrr)} potential MRR · ${a.trials.endingSoon} ending in 7 days`));
  for (const it of [...a.pastDue.items.map((i) => ({ ...i, k: 'past due' })), ...a.scheduled.items.map((i) => ({ ...i, k: 'cancels' }))].slice(0, 6)) {
    L.push(dim(`    ${it.k.padEnd(9)} ${it.name.slice(0, 28).padEnd(28)} ${$(it.mrr).padStart(12)}${it.date ? `  on ${shortDate(it.date, r.period.tz)}` : ''}`));
  }
  L.push('');

  if (r.topWins.length || r.topLosses.length) {
    L.push(bold('Top movers'));
    for (const m of [...r.topWins, ...r.topLosses]) {
      L.push(`  ${(m.delta > 0 ? '▲' : '▼')} ${m.name.slice(0, 30).padEnd(30)} ${MOVEMENT_LABEL[m.type].padEnd(13)}${$(m.delta, true).padStart(12)}  ${dim(m.plan)}`);
    }
    L.push('');
  }
  if (r.churnReasons.length) {
    L.push(bold('Why customers left'));
    for (const x of r.churnReasons) L.push(row(`  ${x.reason}`, $(x.mrr), `${x.customers} customer(s)`));
    L.push('');
  }
  if (r.planMix.length) {
    L.push(bold('MRR by plan'));
    for (const x of r.planMix.slice(0, 8)) L.push(row(`  ${x.plan.slice(0, 22)}`, $(x.mrr), `${formatPct(x.share)} · ${x.customers} customers`));
    L.push('');
  }
  if (r.trend.length) {
    L.push(bold(`MRR trend (${r.trend.length} months)  ${sparkline(r.trend.map((t) => t.mrr))}`));
    for (const t of r.trend) {
      L.push(dim(`  ${t.key}  ${$(t.mrr).padStart(12)}  ${$(t.netNewMrr, true).padStart(11)} net new  ${String(t.customers).padStart(5)} customers  churn ${formatPct(t.customerChurnRate)}${t.partial ? '  (in progress)' : ''}`));
    }
    L.push('');
  }
  if (r.insights) {
    L.push(bold(`Summary${r.insights.source === 'ai' ? ` (AI: ${r.insights.model})` : ''}`));
    L.push(`  ${r.insights.headline}`);
    for (const b of r.insights.bullets) L.push(`  • ${b}`);
    L.push('');
  }
  for (const w of r.warnings) L.push(`  ! ${w}`);
  return L.join('\n');
}
