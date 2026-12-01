// Assembles the full founder report from a Dataset: the period's metrics, the previous period for
// comparison, a monthly trend, MRR at risk, plan mix, top movers, churn reasons and LTV.
import { customerLabel, type Dataset } from './dataset.ts';
import { computePeriod, indexDataset, type Movement, type MovementType, type PeriodMetrics } from './metrics.ts';
import { round2 } from './money.ts';
import { previousPeriod, trailingMonths, type Period } from './time.ts';

export interface TrendPoint {
  key: string;
  label: string;
  mrr: number;
  customers: number;
  netNewMrr: number;
  newMrr: number;
  churnMrr: number;
  customerChurnRate: number | null;
  partial: boolean;
}

export interface Mover {
  customerId: string;
  name: string;
  plan: string;
  type: MovementType;
  delta: number;
  before: number;
  after: number;
  at: number;
}

export interface RiskItem {
  customerId: string;
  name: string;
  subscriptionId: string;
  plan: string;
  mrr: number;
  date: number | null;
}

export interface ChurnReason {
  reason: string;
  voluntary: boolean;
  customers: number;
  mrr: number;
}

export interface CustomerRow {
  customerId: string;
  name: string;
  email: string | null;
  plan: string;
  openingMrr: number;
  closingMrr: number;
  change: number;
  movements: string;
}

export interface Insights {
  headline: string;
  bullets: string[];
  source: 'ai' | 'rules';
  model?: string;
}

export interface Report {
  client: string | null;
  generatedAt: number;
  source: string;
  livemode: boolean | null;
  currency: string;
  period: Period;
  /** True when the period is still running (numbers are "so far"). */
  inProgress: boolean;
  current: Omit<PeriodMetrics, 'detail'>;
  previous: Omit<PeriodMetrics, 'detail'>;
  trend: TrendPoint[];
  /** ARPU / average monthly customer churn of the last 3 complete months (x gross margin). */
  ltv: number | null;
  avgMonthlyChurn3m: number | null;
  grossMargin: number;
  atRisk: {
    pastDue: { count: number; mrr: number; items: RiskItem[] };
    scheduled: { count: number; mrr: number; items: RiskItem[] };
    trials: { count: number; potentialMrr: number; endingSoon: number };
  };
  planMix: { plan: string; mrr: number; customers: number; share: number }[];
  topWins: Mover[];
  topLosses: Mover[];
  churnReasons: ChurnReason[];
  rows: CustomerRow[];
  warnings: string[];
  insights: Insights | null;
}

export interface ReportOptions {
  now: number;
  trendMonths?: number;
  grossMargin?: number;
  client?: string | null;
  topN?: number;
}

const FEEDBACK_LABELS: Record<string, string> = {
  too_expensive: 'Too expensive',
  missing_features: 'Missing features',
  switched_service: 'Switched to a competitor',
  unused: 'Not using it enough',
  customer_service: 'Customer service',
  too_complex: 'Too complex',
  low_quality: 'Quality issues',
  other: 'Other',
};

function strip(m: PeriodMetrics): Omit<PeriodMetrics, 'detail'> {
  const { detail: _detail, ...rest } = m;
  return rest;
}

function clamp<T extends { start: number; end: number }>(p: T, now: number): T {
  return p.end > now + 1 ? { ...p, end: Math.max(p.start + 1, now + 1) } : p;
}

export function buildReport(ds: Dataset, period: Period, opts: ReportOptions): Report {
  const { now } = opts;
  const topN = opts.topN ?? 5;
  const grossMargin = opts.grossMargin ?? 1;
  const index = indexDataset(ds);
  const inProgress = period.end > now + 1;
  const curP = clamp(period, now);
  const prevP = previousPeriod(period);
  const current = computePeriod(index, curP);
  const previous = computePeriod(index, clamp(prevP, now));

  // Trend: N calendar months ending with the month that contains the period's end.
  const months = trailingMonths(Math.min(period.end - 1, now), opts.trendMonths ?? 12, period.tz);
  const trend: TrendPoint[] = months.map((mp) => {
    const m = computePeriod(index, clamp(mp, now));
    return {
      key: mp.key,
      label: mp.label,
      mrr: m.closingMrr,
      customers: m.closingCustomers,
      netNewMrr: m.netNewMrr,
      newMrr: m.movements.new.mrr,
      churnMrr: m.movements.churn.mrr,
      customerChurnRate: m.customerChurnRate,
      partial: mp.end > now + 1,
    };
  });

  const complete = trend.filter((t) => !t.partial && t.customerChurnRate != null).slice(-3);
  const avgMonthlyChurn3m = complete.length ? complete.reduce((s, t) => s + t.customerChurnRate!, 0) / complete.length : null;
  const ltv = avgMonthlyChurn3m && avgMonthlyChurn3m > 0 ? round2((current.arpu * grossMargin) / avgMonthlyChurn3m) : null;

  // Plan of each customer at a given instant (biggest segment).
  const planAt = (customerId: string, t: number): string => {
    const segs = (index.byCustomer.get(customerId) ?? []).filter((s) => s.from <= t && (s.to == null || s.to > t));
    const best = segs.sort((a, b) => b.mrr - a.mrr)[0] ?? (index.byCustomer.get(customerId) ?? []).at(-1);
    return best?.plan ?? 'n/a';
  };

  const toMover = (mv: Movement): Mover => ({
    customerId: mv.customerId,
    name: customerLabel(ds, mv.customerId),
    plan: planAt(mv.customerId, mv.delta > 0 ? mv.at : mv.at - 1),
    type: mv.type,
    delta: round2(mv.delta),
    before: round2(mv.before),
    after: round2(mv.after),
    at: mv.at,
  });
  const topWins = current.detail.filter((m) => m.delta > 0).sort((a, b) => b.delta - a.delta).slice(0, topN).map(toMover);
  const topLosses = current.detail.filter((m) => m.delta < 0).sort((a, b) => a.delta - b.delta).slice(0, topN).map(toMover);

  // Plan mix at the close of the period.
  const closeAt = curP.end - 1;
  const mix = new Map<string, { mrr: number; customers: Set<string> }>();
  for (const [cid, segs] of index.byCustomer) {
    for (const s of segs) {
      if (!(s.from <= closeAt && (s.to == null || s.to > closeAt))) continue;
      const e = mix.get(s.plan) ?? { mrr: 0, customers: new Set<string>() };
      e.mrr += s.mrr;
      e.customers.add(cid);
      mix.set(s.plan, e);
    }
  }
  const planMix = [...mix.entries()]
    .map(([plan, e]) => ({ plan, mrr: round2(e.mrr), customers: e.customers.size, share: current.closingMrr ? e.mrr / current.closingMrr : 0 }))
    .sort((a, b) => b.mrr - a.mrr);

  // MRR at risk, as of now.
  const live = ds.subscriptions.filter((s) => s.mrrNow > 0);
  const risk = (s: (typeof live)[number], date: number | null): RiskItem => ({
    customerId: s.customerId,
    name: customerLabel(ds, s.customerId),
    subscriptionId: s.id,
    plan: s.plan,
    mrr: round2(s.mrrNow),
    date,
  });
  const pastDue = live.filter((s) => s.status === 'past_due').map((s) => risk(s, null)).sort((a, b) => b.mrr - a.mrr);
  const scheduled = live.filter((s) => s.cancelAt != null && s.cancelAt > now).map((s) => risk(s, s.cancelAt)).sort((a, b) => b.mrr - a.mrr);
  const trials = ds.subscriptions.filter((s) => s.status === 'trialing');
  const sum = (xs: { mrr: number }[]) => round2(xs.reduce((a, x) => a + x.mrr, 0));

  // Why customers left during the period (Stripe cancellation feedback / reason).
  const reasons = new Map<string, ChurnReason>();
  const churnedIds = new Set(current.detail.filter((m) => m.type === 'churn').map((m) => m.customerId));
  for (const s of ds.subscriptions) {
    if (s.endedAt == null || s.endedAt < curP.start || s.endedAt >= curP.end || !churnedIds.has(s.customerId)) continue;
    const involuntary = s.cancelReason === 'payment_failed' || s.cancelReason === 'payment_disputed';
    const label = involuntary ? 'Failed payment (involuntary)' : FEEDBACK_LABELS[s.cancelFeedback ?? ''] ?? (s.cancelReason === 'cancellation_requested' ? 'No reason given' : 'Unknown');
    const e = reasons.get(label) ?? { reason: label, voluntary: !involuntary, customers: 0, mrr: 0 };
    e.customers++;
    e.mrr = round2(e.mrr + s.listMrr);
    reasons.set(label, e);
  }

  // Per-customer rows (CSV export).
  const moveByCustomer = new Map<string, string[]>();
  for (const m of current.detail) moveByCustomer.set(m.customerId, [...(moveByCustomer.get(m.customerId) ?? []), m.type]);
  const rows: CustomerRow[] = [];
  for (const cid of index.customerIds()) {
    const opening = index.valueAt(cid, curP.start - 1);
    const closing = index.valueAt(cid, curP.end - 1);
    if (opening <= 0.005 && closing <= 0.005 && !moveByCustomer.has(cid)) continue;
    const c = ds.customers.get(cid);
    rows.push({
      customerId: cid,
      name: customerLabel(ds, cid),
      email: c?.email ?? null,
      plan: planAt(cid, closing > 0 ? closeAt : curP.start - 1),
      openingMrr: round2(opening),
      closingMrr: round2(closing),
      change: round2(closing - opening),
      movements: [...new Set(moveByCustomer.get(cid) ?? [])].join('+'),
    });
  }
  rows.sort((a, b) => b.closingMrr - a.closingMrr || a.change - b.change);

  return {
    client: opts.client ?? null,
    generatedAt: now,
    source: ds.source,
    livemode: ds.livemode,
    currency: ds.currency,
    period,
    inProgress,
    current: strip(current),
    previous: strip(previous),
    trend,
    ltv,
    avgMonthlyChurn3m,
    grossMargin,
    atRisk: {
      pastDue: { count: pastDue.length, mrr: sum(pastDue), items: pastDue.slice(0, topN) },
      scheduled: { count: scheduled.length, mrr: sum(scheduled), items: scheduled.slice(0, topN) },
      trials: {
        count: trials.length,
        potentialMrr: round2(trials.reduce((a, s) => a + s.listMrr, 0)),
        endingSoon: trials.filter((s) => s.trialEnd != null && s.trialEnd > now && s.trialEnd <= now + 7 * 86_400_000).length,
      },
    },
    planMix,
    topWins,
    topLosses,
    churnReasons: [...reasons.values()].sort((a, b) => b.mrr - a.mrr),
    rows,
    warnings: [...ds.warnings],
    insights: null,
  };
}
