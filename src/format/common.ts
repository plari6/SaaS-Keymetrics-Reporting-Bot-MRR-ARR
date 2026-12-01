import { formatMoney, formatPct } from '../money.ts';
import type { MovementType } from '../metrics.ts';
import type { Report } from '../report.ts';

export const MOVEMENT_LABEL: Record<MovementType, string> = {
  new: 'New',
  expansion: 'Expansion',
  reactivation: 'Reactivation',
  contraction: 'Contraction',
  churn: 'Churn',
};

const BARS = '▁▂▃▄▅▆▇█';

export function sparkline(values: number[]): string {
  if (!values.length) return '';
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (max - min < 1e-9) return BARS[3]!.repeat(values.length);
  return values.map((v) => BARS[Math.round(((v - min) / (max - min)) * (BARS.length - 1))]).join('');
}

/** "+12.5% vs Oct" style comparison for a money value. */
export function moneyDelta(cur: number, prev: number, currency: string): string {
  if (Math.abs(prev) < 0.005) return Math.abs(cur) < 0.005 ? 'flat' : 'new';
  const pct = (cur - prev) / Math.abs(prev);
  const arrow = pct > 0.0005 ? '▲' : pct < -0.0005 ? '▼' : '•';
  return `${arrow} ${formatPct(pct, { sign: true })} (${formatMoney(cur - prev, currency, { sign: true })})`;
}

/** Rate comparison in percentage points; `lowerIsBetter` flips the arrow meaning only in emoji formats. */
export function rateDelta(cur: number | null, prev: number | null): string {
  if (cur == null || prev == null) return '';
  const pp = (cur - prev) * 100;
  if (Math.abs(pp) < 0.05) return '• flat';
  return `${pp > 0 ? '▲' : '▼'} ${pp > 0 ? '+' : ''}${pp.toFixed(1)} pts`;
}

export function shortDate(ms: number, tz: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'short', day: 'numeric' }).format(new Date(ms));
}

export function periodTitle(r: Report): string {
  return `${r.client ? `${r.client} · ` : ''}${r.period.label}${r.inProgress ? ' (in progress)' : ''}`;
}

export function ratio(v: number | null): string {
  return v == null ? 'n/a' : v.toFixed(2);
}
