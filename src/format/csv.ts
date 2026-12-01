// CSV exports: per-customer MRR for the period, and the monthly trend.
import type { Report } from '../report.ts';

function cell(v: unknown): string {
  if (v == null) return '';
  let s = String(v);
  // Neutralise spreadsheet formulas (CSV injection) in customer-provided text.
  if (/^[=+\-@\t\r]/.test(s) && typeof v === 'string') s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(header: string[], rows: unknown[][]): string {
  return [header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

export function customersCsv(r: Report): string {
  return toCsv(
    ['customer_id', 'name', 'email', 'plan', `opening_mrr_${r.currency}`, `closing_mrr_${r.currency}`, 'change', 'movements'],
    r.rows.map((x) => [x.customerId, x.name, x.email, x.plan, x.openingMrr.toFixed(2), x.closingMrr.toFixed(2), x.change.toFixed(2), x.movements]),
  );
}

export function trendCsv(r: Report): string {
  return toCsv(
    ['month', `mrr_${r.currency}`, 'customers', 'net_new_mrr', 'new_mrr', 'churned_mrr', 'customer_churn_rate', 'in_progress'],
    r.trend.map((t) => [t.key, t.mrr.toFixed(2), t.customers, t.netNewMrr.toFixed(2), t.newMrr.toFixed(2), t.churnMrr.toFixed(2), t.customerChurnRate == null ? '' : t.customerChurnRate.toFixed(4), t.partial]),
  );
}
