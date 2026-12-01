// SaaS metrics engine: MRR movements per period (new, expansion, contraction, churn, reactivation),
// customer and revenue churn, NRR/GRR, ARPU, quick ratio. Works on any Dataset, whatever its source.
//
// Method: for every customer, walk each point in the period where their total MRR changes and classify
// the step. So a customer who signs up and upgrades in the same month counts as New + Expansion, and a
// customer who signs up and cancels in the same month counts as New + Churn (nothing is netted away).
import type { Dataset, Segment } from './dataset.ts';
import { round2 } from './money.ts';
import type { Period } from './time.ts';

export type MovementType = 'new' | 'expansion' | 'contraction' | 'churn' | 'reactivation';
export const MOVEMENT_TYPES: readonly MovementType[] = ['new', 'expansion', 'reactivation', 'contraction', 'churn'];

export interface Movement {
  customerId: string;
  type: MovementType;
  at: number;
  before: number;
  after: number;
  /** after - before (negative for contraction/churn). */
  delta: number;
}

export interface PeriodMetrics {
  periodKey: string;
  openingMrr: number;
  closingMrr: number;
  openingCustomers: number;
  closingCustomers: number;
  movements: Record<MovementType, { mrr: number; customers: number }>;
  netNewMrr: number;
  /** Closing vs opening MRR. */
  growthRate: number | null;
  arr: number;
  /** Average revenue per paying customer (closing). */
  arpu: number;
  /** Opening customers that have no MRR at the close / opening customers. */
  customerChurnRate: number | null;
  churnedCustomers: number;
  /** (churn + contraction) / opening MRR. */
  grossMrrChurnRate: number | null;
  /** (churn + contraction - expansion) / opening MRR; negative = "negative churn". */
  netMrrChurnRate: number | null;
  /** Net revenue retention of the opening cohort. */
  nrr: number | null;
  /** Gross revenue retention of the opening cohort (expansion not counted). */
  grr: number | null;
  /** (new + expansion + reactivation) / (churn + contraction). */
  quickRatio: number | null;
  detail: Movement[];
}

const EPS = 0.005; // half a cent: ignore float noise

export class MrrIndex {
  readonly byCustomer = new Map<string, Segment[]>();
  private firstPaid = new Map<string, number>();

  constructor(segments: Segment[]) {
    for (const s of segments) {
      if (s.mrr <= 0 || (s.to != null && s.to <= s.from)) continue;
      const list = this.byCustomer.get(s.customerId) ?? [];
      list.push(s);
      this.byCustomer.set(s.customerId, list);
      const fp = this.firstPaid.get(s.customerId);
      if (fp == null || s.from < fp) this.firstPaid.set(s.customerId, s.from);
    }
  }

  /** Customer MRR at instant t. */
  valueAt(customerId: string, t: number): number {
    let v = 0;
    for (const s of this.byCustomer.get(customerId) ?? []) if (s.from <= t && (s.to == null || s.to > t)) v += s.mrr;
    return v;
  }

  totalAt(t: number): { mrr: number; customers: number } {
    let mrr = 0;
    let customers = 0;
    for (const id of this.byCustomer.keys()) {
      const v = this.valueAt(id, t);
      if (v > EPS) {
        mrr += v;
        customers++;
      }
    }
    return { mrr, customers };
  }

  /** Every instant in [from, to) where this customer's MRR may change. */
  changePoints(customerId: string, from: number, to: number): number[] {
    const pts = new Set<number>();
    for (const s of this.byCustomer.get(customerId) ?? []) {
      if (s.from >= from && s.from < to) pts.add(s.from);
      if (s.to != null && s.to >= from && s.to < to) pts.add(s.to);
    }
    return [...pts].sort((a, b) => a - b);
  }

  /** Did this customer pay anything before t? (Distinguishes New from Reactivation.) */
  paidBefore(customerId: string, t: number): boolean {
    const fp = this.firstPaid.get(customerId);
    return fp != null && fp < t;
  }

  customerIds(): IterableIterator<string> {
    return this.byCustomer.keys();
  }
}

function ratio(num: number, den: number): number | null {
  return den > EPS ? num / den : null;
}

/** Metrics for one period. Opening = MRR just before `start`; closing = MRR just before `end`. */
export function computePeriod(index: MrrIndex, period: Pick<Period, 'key' | 'start' | 'end'>): PeriodMetrics {
  const { start, end } = period;
  const movements: Record<MovementType, { mrr: number; customers: number }> = {
    new: { mrr: 0, customers: 0 },
    expansion: { mrr: 0, customers: 0 },
    contraction: { mrr: 0, customers: 0 },
    churn: { mrr: 0, customers: 0 },
    reactivation: { mrr: 0, customers: 0 },
  };
  const counted: Record<MovementType, Set<string>> = {
    new: new Set(), expansion: new Set(), contraction: new Set(), churn: new Set(), reactivation: new Set(),
  };
  const detail: Movement[] = [];
  let openingMrr = 0;
  let closingMrr = 0;
  let openingCustomers = 0;
  let closingCustomers = 0;
  let churnedCustomers = 0;
  let cohortClosing = 0;
  let cohortRetainedFloor = 0;

  for (const id of index.customerIds()) {
    const opening = index.valueAt(id, start - 1);
    let prev = opening;
    for (const t of index.changePoints(id, start, end)) {
      const next = index.valueAt(id, t);
      const delta = next - prev;
      if (Math.abs(delta) > EPS) {
        let type: MovementType;
        if (prev <= EPS) type = index.paidBefore(id, t) ? 'reactivation' : 'new';
        else if (next <= EPS) type = 'churn';
        else type = delta > 0 ? 'expansion' : 'contraction';
        movements[type].mrr += Math.abs(delta);
        counted[type].add(id);
        detail.push({ customerId: id, type, at: t, before: prev, after: next, delta });
      }
      prev = next;
    }
    const closing = index.valueAt(id, end - 1);
    if (opening > EPS) {
      openingMrr += opening;
      openingCustomers++;
      cohortClosing += closing;
      cohortRetainedFloor += Math.min(opening, closing);
      if (closing <= EPS) churnedCustomers++;
    }
    if (closing > EPS) {
      closingMrr += closing;
      closingCustomers++;
    }
  }
  for (const t of Object.keys(movements) as MovementType[]) {
    movements[t].customers = counted[t].size;
    movements[t].mrr = round2(movements[t].mrr);
  }

  const m = movements;
  const gained = m.new.mrr + m.expansion.mrr + m.reactivation.mrr;
  const lost = m.churn.mrr + m.contraction.mrr;
  return {
    periodKey: period.key,
    openingMrr: round2(openingMrr),
    closingMrr: round2(closingMrr),
    openingCustomers,
    closingCustomers,
    movements,
    netNewMrr: round2(gained - lost),
    growthRate: ratio(closingMrr - openingMrr, openingMrr),
    arr: round2(closingMrr * 12),
    arpu: closingCustomers ? round2(closingMrr / closingCustomers) : 0,
    customerChurnRate: openingCustomers ? churnedCustomers / openingCustomers : null,
    churnedCustomers,
    grossMrrChurnRate: ratio(lost, openingMrr),
    netMrrChurnRate: ratio(lost - m.expansion.mrr, openingMrr),
    nrr: ratio(cohortClosing, openingMrr),
    grr: ratio(cohortRetainedFloor, openingMrr),
    quickRatio: lost > EPS ? gained / lost : null,
    detail: detail.sort((a, b) => a.at - b.at),
  };
}

export function indexDataset(ds: Dataset): MrrIndex {
  return new MrrIndex(ds.segments);
}
