// The normalized data model every source produces and the metrics engine consumes.
// A Segment says "this customer paid `mrr` per month (reporting currency) from `from` until `to`".
// Customer MRR at time t = sum of the customer's segments with from <= t < to.

export interface Segment {
  customerId: string;
  subscriptionId: string;
  from: number;
  /** Exclusive end (epoch ms); null = still running. */
  to: number | null;
  /** Monthly recurring revenue in the reporting currency (major units). */
  mrr: number;
  plan: string;
}

export interface CustomerInfo {
  id: string;
  name: string;
  email: string | null;
  country: string | null;
}

export interface SubscriptionInfo {
  id: string;
  customerId: string;
  status: string;
  plan: string;
  /** Original currency of the subscription. */
  currency: string;
  /** MRR right now in the reporting currency (after current discounts; 0 when not counted). */
  mrrNow: number;
  /** MRR before discounts / status rules, reporting currency (used for trials and at-risk). */
  listMrr: number;
  partial: boolean;
  startedAt: number;
  trialEnd: number | null;
  /** Future end date of a scheduled cancellation (cancel_at_period_end / cancel_at). */
  cancelAt: number | null;
  canceledAt: number | null;
  endedAt: number | null;
  cancelFeedback: string | null;
  cancelReason: string | null;
}

export interface Dataset {
  source: string;
  currency: string;
  fetchedAt: number;
  livemode: boolean | null;
  customers: Map<string, CustomerInfo>;
  segments: Segment[];
  subscriptions: SubscriptionInfo[];
  warnings: string[];
}

/** Keep `base` before `cutoff` and `overlay` from `cutoff` on (used to put exact invoice history on top). */
export function spliceSegments(base: Segment[], overlay: Segment[], cutoff: number): Segment[] {
  const out: Segment[] = [];
  for (const s of base) {
    if (s.from >= cutoff) continue;
    out.push({ ...s, to: s.to == null || s.to > cutoff ? cutoff : s.to });
  }
  for (const s of overlay) {
    if (s.to != null && s.to <= cutoff) continue;
    out.push({ ...s, from: Math.max(s.from, cutoff) });
  }
  return out;
}

export function customerLabel(ds: Dataset, id: string): string {
  const c = ds.customers.get(id);
  return c?.name || c?.email || id;
}
