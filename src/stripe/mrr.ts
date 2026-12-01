// MRR math for Stripe prices, subscriptions and invoice lines. Amounts here are in MINOR units of the
// object's own currency; conversion to the reporting currency happens in the sources.
import type {
  StripeCoupon,
  StripeDiscount,
  StripeInvoiceLine,
  StripePlan,
  StripePrice,
  StripeSubscription,
  StripeSubscriptionItem,
} from './schemas.ts';

const PER_MONTH: Record<string, number> = { day: 365 / 12, week: 52 / 12, month: 1, year: 1 / 12 };
const DAY_S = 86_400;

/** Price from an item or line, converting the legacy `plan` object when needed. */
export function priceOf(item: { price?: StripePrice | null; plan?: StripePlan | null }): StripePrice | null {
  if (item.price) return item.price;
  const plan = item.plan;
  if (!plan) return null;
  return {
    id: plan.id,
    nickname: plan.nickname,
    product: plan.product,
    currency: plan.currency,
    unit_amount: plan.amount,
    unit_amount_decimal: plan.amount_decimal,
    billing_scheme: plan.billing_scheme,
    tiers: plan.tiers,
    tiers_mode: plan.tiers_mode,
    recurring: { interval: plan.interval, interval_count: plan.interval_count, usage_type: plan.usage_type },
  };
}

export function productId(price: StripePrice | null): string | null {
  const p = price?.product;
  if (!p) return null;
  return typeof p === 'string' ? p : p.id;
}

export function planName(price: StripePrice | null, products: Map<string, string> = new Map()): string {
  if (!price) return 'Unknown plan';
  const p = price.product;
  if (p && typeof p === 'object' && p.name) return p.name;
  const pid = productId(price);
  if (pid && products.has(pid)) return products.get(pid)!;
  return price.nickname || price.lookup_key || price.id;
}

/** Amount (minor units) for ONE billing period of `quantity` units, or null if it can't be known. */
export function periodAmount(price: StripePrice | null, quantity = 1): number | null {
  if (!price) return null;
  if (price.billing_scheme === 'tiered') {
    const tiers = price.tiers;
    if (!tiers?.length) return null; // tiers not expanded
    const unit = (t: (typeof tiers)[number]) => Number(t.unit_amount_decimal ?? t.unit_amount ?? 0);
    const flat = (t: (typeof tiers)[number]) => Number(t.flat_amount_decimal ?? t.flat_amount ?? 0);
    if (price.tiers_mode === 'volume') {
      const tier = tiers.find((t) => t.up_to == null || quantity <= t.up_to) ?? tiers.at(-1)!;
      return unit(tier) * quantity + flat(tier);
    }
    let total = 0;
    let prevCap = 0;
    for (const t of tiers) {
      const cap = t.up_to == null ? Infinity : t.up_to;
      const inTier = Math.max(0, Math.min(quantity, cap) - prevCap);
      if (inTier > 0) total += unit(t) * inTier + flat(t);
      prevCap = cap;
      if (quantity <= cap) break;
    }
    return total;
  }
  const unit = price.unit_amount ?? (price.unit_amount_decimal != null ? Number(price.unit_amount_decimal) : null);
  if (unit == null || !Number.isFinite(unit)) return null;
  return unit * quantity;
}

/** Monthly amount (minor units); 0 for one-time prices, null when unknowable (metered / missing tiers). */
export function monthlyAmount(price: StripePrice | null, quantity = 1): number | null {
  const rec = price?.recurring;
  if (!price || !rec) return 0;
  if (rec.usage_type === 'metered') return null;
  const perMonth = PER_MONTH[rec.interval];
  if (!perMonth) return null;
  const amount = periodAmount(price, quantity);
  if (amount == null) return null;
  return (amount * perMonth) / (rec.interval_count || 1);
}

export interface ItemBreakdown {
  itemId: string;
  priceId: string | null;
  plan: string;
  quantity: number;
  interval: string;
  monthlyMinor: number | null;
}

export interface SubscriptionBase {
  /** MRR before discounts, minor units. */
  minor: number;
  currency: string;
  /** True when some items are metered or tiered without tier data: real MRR may be higher. */
  partial: boolean;
  plan: string;
  items: ItemBreakdown[];
}

export function subscriptionBase(sub: StripeSubscription, products: Map<string, string> = new Map()): SubscriptionBase {
  const items = sub.items.data;
  const firstPrice = items[0] ? priceOf(items[0]) : null;
  const currency = (sub.currency ?? firstPrice?.currency ?? 'usd').toLowerCase();
  let minor = 0;
  let partial = false;
  const breakdown: ItemBreakdown[] = [];
  for (const item of items as StripeSubscriptionItem[]) {
    const price = priceOf(item);
    const quantity = item.quantity ?? 1;
    const monthly = monthlyAmount(price, quantity);
    if (monthly == null) partial = true;
    else minor += monthly;
    const rec = price?.recurring;
    breakdown.push({
      itemId: item.id,
      priceId: price?.id ?? null,
      plan: planName(price, products),
      quantity,
      interval: rec ? `${rec.interval_count && rec.interval_count > 1 ? `${rec.interval_count} ` : ''}${rec.interval}` : 'one-time',
      monthlyMinor: monthly,
    });
  }
  // Plan label = the item with the biggest MRR (add-ons don't rename the plan).
  const main = [...breakdown].sort((a, b) => (b.monthlyMinor ?? 0) - (a.monthlyMinor ?? 0))[0];
  const plan = main ? (breakdown.length > 1 ? `${main.plan} +${breakdown.length - 1}` : main.plan) : 'No items';
  return { minor, currency, partial, plan, items: breakdown };
}

export interface CouponWindow {
  coupon: StripeCoupon;
  /** epoch ms; null = since forever */
  start: number | null;
  /** epoch ms; null = never ends */
  end: number | null;
}

/** Coupon of a discount, wherever the API version put it. Strings are ids that must be resolved. */
export function couponRef(d: StripeDiscount): string | StripeCoupon | null {
  return d.coupon ?? d.source?.coupon ?? null;
}

/**
 * Apply recurring coupons to a monthly amount. "once" coupons are ignored: a one-off discount is not a
 * change in recurring revenue (the standard used by Baremetrics, ChartMogul and ProfitWell).
 */
export function applyCoupons(minor: number, currency: string, coupons: StripeCoupon[]): number {
  let total = minor;
  for (const c of coupons) {
    if (c.duration === 'once') continue;
    if (c.percent_off) total *= 1 - c.percent_off / 100;
    else if (c.amount_off && (!c.currency || c.currency.toLowerCase() === currency)) total -= c.amount_off;
  }
  return Math.max(0, total);
}

/** Split [from, to) into pieces where the set of active coupons is constant, with the discounted MRR of each. */
export function discountedPieces(
  baseMinor: number,
  currency: string,
  from: number,
  to: number | null,
  windows: CouponWindow[],
): { from: number; to: number | null; minor: number }[] {
  const cuts = new Set<number>([from]);
  for (const w of windows) {
    if (w.start != null && w.start > from && (to == null || w.start < to)) cuts.add(w.start);
    if (w.end != null && w.end > from && (to == null || w.end < to)) cuts.add(w.end);
  }
  const points = [...cuts].sort((a, b) => a - b);
  const pieces: { from: number; to: number | null; minor: number }[] = [];
  for (let i = 0; i < points.length; i++) {
    const a = points[i]!;
    const b = i + 1 < points.length ? points[i + 1]! : to;
    const active = windows.filter((w) => (w.start == null || w.start <= a) && (w.end == null || w.end > a)).map((w) => w.coupon);
    const minor = applyCoupons(baseMinor, currency, active);
    const last = pieces.at(-1);
    if (last && Math.abs(last.minor - minor) < 1e-9) last.to = b; // merge equal neighbours
    else pieces.push({ from: a, to: b, minor });
  }
  return pieces;
}

/** Billing period length (seconds) -> monthly multiplier, snapping calendar months (28-31 days) to 1. */
export function periodToMonthly(seconds: number): number {
  const days = seconds / DAY_S;
  if (days >= 27 && days <= 32) return 1;
  if (days >= 6 && days <= 8) return 52 / 12;
  if (days >= 85 && days <= 95) return 1 / 3;
  if (days >= 178 && days <= 186) return 1 / 6;
  if (days >= 360 && days <= 370) return 1 / 12;
  return 365.25 / 12 / days;
}

export function lineSubscriptionId(line: StripeInvoiceLine): string | null {
  const s = line.subscription;
  if (s) return typeof s === 'string' ? s : s.id;
  return line.parent?.subscription_item_details?.subscription ?? null;
}

export function isRecurringLine(line: StripeInvoiceLine): boolean {
  if (line.price?.recurring || line.plan) return true;
  if (line.type === 'subscription') return true;
  return line.parent?.type === 'subscription_item_details';
}

export function isProration(line: StripeInvoiceLine): boolean {
  return Boolean(line.proration || line.parent?.subscription_item_details?.proration);
}

/** Monthly value (minor units) of a recurring invoice line after its discounts, or null when not MRR. */
export function lineMonthly(line: StripeInvoiceLine): number | null {
  if (!isRecurringLine(line) || isProration(line)) return null;
  const p = line.period;
  if (!p || p.end - p.start < DAY_S) return null;
  const gross = line.amount_excluding_tax ?? line.amount;
  const discounts = (line.discount_amounts ?? []).reduce((s, d) => s + d.amount, 0);
  const net = gross - discounts;
  if (net <= 0) return null;
  const price = priceOf(line);
  // Prefer the price's own interval (exact) over the period length (approximate).
  const rec = price?.recurring;
  if (rec && rec.usage_type !== 'metered' && PER_MONTH[rec.interval]) return (net * PER_MONTH[rec.interval]!) / (rec.interval_count || 1);
  return net * periodToMonthly(p.end - p.start);
}
