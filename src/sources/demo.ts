// Deterministic demo data: a realistic 14-month SaaS (trials, plan upgrades/downgrades, seat expansion,
// coupons, voluntary + involuntary churn with feedback, win-backs, EUR customers, dunning, scheduled
// cancellations), as raw Stripe-shaped subscriptions AND invoices. Dates are relative to `now`, so the
// demo always looks current. Same seed -> same company.
import type { StripeBundle } from './stripe.ts';

const DAY = 86_400_000;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function addMonths(ms: number, n: number): number {
  const d = new Date(ms);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  const dim = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, dim));
  return d.getTime();
}

interface DemoPrice {
  id: string;
  product: string;
  currency: string;
  unit_amount: number;
  interval: 'month' | 'year';
  tier: number;
  seats?: boolean;
}

const PRODUCTS = [
  { id: 'prod_starter', name: 'Starter' },
  { id: 'prod_growth', name: 'Growth' },
  { id: 'prod_pro', name: 'Pro' },
  { id: 'prod_business', name: 'Business (per seat)' },
];

const PRICES: DemoPrice[] = [
  { id: 'price_starter_m', product: 'prod_starter', currency: 'usd', unit_amount: 2900, interval: 'month', tier: 0 },
  { id: 'price_growth_m', product: 'prod_growth', currency: 'usd', unit_amount: 9900, interval: 'month', tier: 1 },
  { id: 'price_pro_m', product: 'prod_pro', currency: 'usd', unit_amount: 29900, interval: 'month', tier: 2 },
  { id: 'price_pro_y', product: 'prod_pro', currency: 'usd', unit_amount: 299000, interval: 'year', tier: 2 },
  { id: 'price_business_seat', product: 'prod_business', currency: 'usd', unit_amount: 4500, interval: 'month', tier: 3, seats: true },
  { id: 'price_growth_eur', product: 'prod_growth', currency: 'eur', unit_amount: 8900, interval: 'month', tier: 1 },
];

const COUPONS = [
  { id: 'LAUNCH20', object: 'coupon', percent_off: 20, amount_off: null, currency: null, duration: 'forever', duration_in_months: null, name: 'Launch 20% forever' },
  { id: 'WELCOME50', object: 'coupon', percent_off: 50, amount_off: null, currency: null, duration: 'repeating', duration_in_months: 3, name: '50% off 3 months' },
];

const A = ['North', 'Blue', 'Bright', 'Iron', 'Silver', 'Pixel', 'Cloud', 'Swift', 'Green', 'Lumen', 'Atlas', 'Nova', 'Delta', 'Cedar', 'Orbit', 'Peak', 'Harbor', 'Quartz', 'Vector', 'Echo'];
const B = ['wind', 'stone', 'leaf', 'path', 'forge', 'wave', 'line', 'craft', 'field', 'bridge', 'scale', 'spark', 'nest', 'grid', 'loop'];
const C = ['Labs', 'Studio', 'Analytics', 'Health', 'Logistics', 'Media', 'Systems', 'Works', 'Legal', 'Finance', 'Agency', 'Commerce'];
const FEEDBACK = ['too_expensive', 'missing_features', 'switched_service', 'unused', 'too_complex', 'customer_service', 'low_quality', null];

interface PriceSpan {
  from: number;
  price: DemoPrice;
  quantity: number;
}

export interface DemoOptions {
  now?: number;
  seed?: number;
  months?: number;
}

export function generateDemoBundle(opts: DemoOptions = {}): StripeBundle {
  const now = opts.now ?? Date.now();
  const rnd = mulberry32(opts.seed ?? 42);
  const months = opts.months ?? 14;
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const startOfHistory = addMonths(now, -months);

  const subscriptions: Record<string, unknown>[] = [];
  const invoices: Record<string, unknown>[] = [];
  const customers: Record<string, unknown>[] = [];
  const usedNames = new Set<string>();
  let subN = 0;
  let invN = 0;

  const priceObj = (p: DemoPrice) => ({
    id: p.id,
    object: 'price',
    product: p.product,
    currency: p.currency,
    unit_amount: p.unit_amount,
    billing_scheme: 'per_unit',
    recurring: { interval: p.interval, interval_count: 1, usage_type: 'licensed' },
  });

  const makeCustomer = (createdAt: number, eur: boolean) => {
    let name = '';
    do name = `${pick(A)}${pick(B)} ${pick(C)}`;
    while (usedNames.has(name));
    usedNames.add(name);
    const id = `cus_demo${String(customers.length + 1).padStart(4, '0')}`;
    const c = {
      id,
      object: 'customer',
      name,
      email: `billing@${name.split(' ')[0]!.toLowerCase()}.${eur ? 'de' : 'com'}`,
      created: Math.floor(createdAt / 1000),
      address: { country: eur ? pick(['DE', 'FR', 'NL', 'ES']) : pick(['US', 'US', 'US', 'CA', 'GB', 'AU']) },
    };
    customers.push(c);
    return c;
  };

  /** Build one subscription (+ invoices) from a price history. */
  const makeSubscription = (o: {
    customer: Record<string, unknown>;
    start: number;
    trialDays: number;
    spans: PriceSpan[];
    endedAt: number | null;
    status: string;
    feedback?: string | null;
    reason?: string | null;
    coupon?: (typeof COUPONS)[number] | null;
    cancelAtPeriodEnd?: boolean;
    pastDueSince?: number | null;
  }) => {
    subN++;
    const id = `sub_demo${String(subN).padStart(4, '0')}`;
    const trialEnd = o.trialDays ? o.start + o.trialDays * DAY : null;
    const payFrom = trialEnd ?? o.start;
    const current = o.spans.at(-1)!;
    // Billing periods from payFrom, on the price's interval.
    let periodStart = payFrom;
    const step = (t: number, p: DemoPrice) => addMonths(t, p.interval === 'year' ? 12 : 1);
    const stop = o.endedAt ?? now;
    let lastPeriod = { start: payFrom, end: step(payFrom, current.price) };
    let guard = 0;
    while (periodStart < stop && guard++ < 200) {
      const span = [...o.spans].reverse().find((s) => s.from <= periodStart) ?? o.spans[0]!;
      const end = step(periodStart, span.price);
      lastPeriod = { start: periodStart, end };
      const gross = span.price.unit_amount * span.quantity;
      let discount = 0;
      if (o.coupon) {
        const couponEnd = o.coupon.duration === 'repeating' ? addMonths(payFrom, o.coupon.duration_in_months ?? 0) : Infinity;
        if (periodStart < couponEnd) discount = Math.round(gross * ((o.coupon.percent_off ?? 0) / 100));
      }
      invN++;
      const isLatest = end > now;
      invoices.push({
        id: `in_demo${String(invN).padStart(5, '0')}`,
        object: 'invoice',
        customer: o.customer.id,
        customer_name: o.customer.name,
        customer_email: o.customer.email,
        currency: span.price.currency,
        created: Math.floor(periodStart / 1000),
        status: isLatest && o.pastDueSince ? 'open' : 'paid',
        subscription: id,
        lines: {
          has_more: false,
          data: [
            {
              id: `il_demo${invN}`,
              object: 'line_item',
              amount: gross,
              currency: span.price.currency,
              quantity: span.quantity,
              type: 'subscription',
              proration: false,
              subscription: id,
              period: { start: Math.floor(periodStart / 1000), end: Math.floor(end / 1000) },
              price: priceObj(span.price),
              discount_amounts: discount ? [{ amount: discount }] : [],
            },
          ],
        },
      });
      periodStart = end;
    }

    const couponDiscount = o.coupon
      ? {
          id: `di_${id}`,
          object: 'discount',
          coupon: o.coupon,
          start: Math.floor(payFrom / 1000),
          end: o.coupon.duration === 'repeating' ? Math.floor(addMonths(payFrom, o.coupon.duration_in_months ?? 0) / 1000) : null,
        }
      : null;
    const sub = {
      id,
      object: 'subscription',
      customer: o.customer,
      status: o.status,
      currency: current.price.currency,
      created: Math.floor(o.start / 1000),
      start_date: Math.floor(o.start / 1000),
      trial_start: o.trialDays ? Math.floor(o.start / 1000) : null,
      trial_end: trialEnd ? Math.floor(trialEnd / 1000) : null,
      ended_at: o.endedAt ? Math.floor(o.endedAt / 1000) : null,
      canceled_at: o.endedAt ? Math.floor(o.endedAt / 1000) - 3 * 86400 : o.cancelAtPeriodEnd ? Math.floor((now - 2 * DAY) / 1000) : null,
      cancel_at: o.cancelAtPeriodEnd ? Math.floor(lastPeriod.end / 1000) : null,
      cancel_at_period_end: Boolean(o.cancelAtPeriodEnd),
      livemode: false,
      items: {
        object: 'list',
        data: [
          {
            id: `si_${id}`,
            object: 'subscription_item',
            price: priceObj(current.price),
            quantity: current.quantity,
            current_period_start: Math.floor((o.status === 'trialing' ? o.start : lastPeriod.start) / 1000),
            current_period_end: Math.floor((o.status === 'trialing' ? (trialEnd ?? now) : lastPeriod.end) / 1000),
          },
        ],
      },
      discounts: couponDiscount ? [couponDiscount] : [],
      cancellation_details: o.endedAt || o.cancelAtPeriodEnd
        ? { reason: o.reason ?? 'cancellation_requested', feedback: o.feedback ?? null, comment: null }
        : { reason: null, feedback: null, comment: null },
      metadata: {},
    };
    subscriptions.push(sub);
    return sub;
  };

  // Customers arrive every month, growing over time.
  for (let mi = 0; mi < months; mi++) {
    const monthStart = addMonths(startOfHistory, mi);
    const monthEnd = Math.min(addMonths(startOfHistory, mi + 1), now);
    const arrivals = 5 + Math.round(mi * 0.8 + rnd() * 3);
    for (let k = 0; k < arrivals; k++) {
      const start = monthStart + Math.floor(rnd() * (monthEnd - monthStart));
      if (start >= now - DAY) continue;
      const eur = rnd() < 0.08;
      const r = rnd();
      let price: DemoPrice;
      if (eur) price = PRICES[5]!;
      else if (r < 0.42) price = PRICES[0]!;
      else if (r < 0.74) price = PRICES[1]!;
      else if (r < 0.86) price = PRICES[2]!;
      else if (r < 0.92) price = PRICES[3]!;
      else price = PRICES[4]!;
      const quantity = price.seats ? 8 + Math.floor(rnd() * 25) : 1;
      const trialDays = rnd() < 0.6 ? 14 : 0;
      const customer = makeCustomer(start, eur);
      const payFrom = start + trialDays * DAY;

      // Trial that never converts.
      if (trialDays && rnd() < 0.12) {
        if (payFrom <= now) makeSubscription({ customer, start, trialDays, spans: [{ from: start, price, quantity }], endedAt: payFrom, status: 'canceled', feedback: pick(FEEDBACK) });
        else makeSubscription({ customer, start, trialDays, spans: [{ from: start, price, quantity }], endedAt: null, status: 'trialing' });
        continue;
      }
      if (payFrom > now) {
        makeSubscription({ customer, start, trialDays, spans: [{ from: start, price, quantity }], endedAt: null, status: 'trialing' });
        continue;
      }

      // Walk billing months: churn, upgrades, downgrades, seat changes.
      const spans: PriceSpan[] = [{ from: payFrom, price, quantity }];
      let t = payFrom;
      let endedAt: number | null = null;
      let reason: string | null = null;
      let feedback: string | null = null;
      const churnP = [0.045, 0.028, 0.015, 0.012][price.tier]!;
      const interval = price.interval === 'year' ? 12 : 1;
      for (;;) {
        const next = addMonths(t, interval);
        if (next > now) break;
        t = next;
        const cur = spans.at(-1)!;
        if (rnd() < churnP * interval) {
          endedAt = t;
          if (rnd() < 0.25) reason = 'payment_failed';
          else {
            reason = 'cancellation_requested';
            feedback = pick(FEEDBACK);
          }
          break;
        }
        const roll = rnd();
        if (cur.price.seats) {
          if (roll < 0.12) spans.push({ from: t, price: cur.price, quantity: cur.quantity + 1 + Math.floor(rnd() * 6) });
          else if (roll < 0.15 && cur.quantity > 5) spans.push({ from: t, price: cur.price, quantity: cur.quantity - 2 });
        } else if (cur.price.interval === 'month' && cur.price.currency === 'usd') {
          if (roll < 0.035 && cur.price.tier < 2) spans.push({ from: t, price: PRICES[cur.price.tier + 1]!, quantity: 1 });
          else if (roll < 0.045 && cur.price.tier > 0) spans.push({ from: t, price: PRICES[cur.price.tier - 1]!, quantity: 1 });
        }
      }
      const coupon = rnd() < 0.12 ? pick(COUPONS) : null;
      makeSubscription({
        customer, start, trialDays, spans, endedAt, status: endedAt ? 'canceled' : 'active', feedback, reason, coupon,
      });

      // Some churned customers come back 2-4 months later.
      if (endedAt && rnd() < 0.22) {
        const back = addMonths(endedAt, 2 + Math.floor(rnd() * 3)) + Math.floor(rnd() * 10) * DAY;
        if (back < now - DAY) {
          const p2 = price.seats || price.currency === 'eur' ? price : PRICES[Math.max(0, price.tier - (rnd() < 0.5 ? 1 : 0))]!;
          makeSubscription({ customer, start: back, trialDays: 0, spans: [{ from: back, price: p2, quantity }], endedAt: null, status: 'active' });
        }
      }
    }
  }

  // Current at-risk signals: a few active subscriptions go past due or schedule a cancellation.
  const active = subscriptions.filter((s) => s.status === 'active');
  for (const s of active.slice(-40).filter((_, i) => i % 11 === 3)) s.status = 'past_due';
  for (const s of active.slice(-60).filter((x, i) => i % 13 === 5 && x.status === "active")) {
    const end = (s.items as { data: { current_period_end: number }[] }).data[0]!.current_period_end;
    s.cancel_at_period_end = true;
    s.cancel_at = end;
    s.canceled_at = Math.floor((now - 2 * DAY) / 1000);
    s.cancellation_details = { reason: 'cancellation_requested', feedback: pick(FEEDBACK), comment: null };
  }
  // Mark the latest invoice of past-due subscriptions as open (in dunning).
  const pastDue = new Set(subscriptions.filter((s) => s.status === 'past_due').map((s) => s.id));
  for (const inv of invoices) if (pastDue.has(inv.subscription as string) && (inv.created as number) * 1000 > now - 31 * DAY) inv.status = 'open';

  return {
    kind: 'stripe-bundle',
    fetchedAt: now,
    livemode: false,
    subscriptions,
    products: PRODUCTS,
    coupons: COUPONS,
    customers,
    invoices,
    invoicesSince: 0,
  };
}
