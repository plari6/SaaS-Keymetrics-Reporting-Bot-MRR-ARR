// Stripe -> Dataset. Fetching (network) and building (pure) are separate, so the same builder runs on
// live API data, on a saved JSON bundle (`export` command / file source) and on the offline demo data.
import type { CustomerInfo, Dataset, Segment, SubscriptionInfo } from '../dataset.ts';
import { spliceSegments } from '../dataset.ts';
import { FxConverter, toMajor } from '../money.ts';
import type { StripeClient } from '../stripe/client.ts';
import {
  couponRef,
  discountedPieces,
  lineMonthly,
  lineSubscriptionId,
  priceOf,
  subscriptionBase,
  type CouponWindow,
} from '../stripe/mrr.ts';
import {
  CouponSchema,
  CustomerSchema,
  InvoiceLineSchema,
  InvoiceSchema,
  SubscriptionSchema,
  type StripeCoupon,
  type StripeCustomer,
  type StripeDiscount,
  type StripeInvoice,
  type StripeSubscription,
} from '../stripe/schemas.ts';

/** Raw Stripe objects, exactly as the API returns them. Also the format of `export` files. */
export interface StripeBundle {
  kind?: 'stripe-bundle';
  fetchedAt?: number;
  livemode?: boolean | null;
  subscriptions: unknown[];
  products?: { id: string; name: string }[];
  coupons?: unknown[];
  customers?: unknown[];
  invoices?: unknown[];
  /** Epoch ms from which `invoices` are complete. */
  invoicesSince?: number;
}

export interface BuildOptions {
  currency: string;
  fx: FxConverter;
  now: number;
  /** Count past_due subscriptions as MRR until Stripe cancels them (default true, the industry norm). */
  countPastDue?: boolean;
  /** Use paid invoices for exact history (upgrades, downgrades, discounts as billed). */
  history?: 'subscriptions' | 'invoices';
  source?: string;
}

const NEVER_PAID = new Set(['incomplete', 'incomplete_expired']);

function sec(v: number | null | undefined): number | null {
  return v == null ? null : v * 1000;
}

function customerIdOf(c: string | StripeCustomer | null | undefined): string | null {
  if (!c) return null;
  return typeof c === 'string' ? c : c.id;
}

function periodStartOf(sub: StripeSubscription): number | null {
  return sec(sub.items.data[0]?.current_period_start ?? sub.current_period_start);
}

export function buildDataset(bundle: StripeBundle, opts: BuildOptions): Dataset {
  const warnings: string[] = [];
  const { fx, now } = opts;
  const countPastDue = opts.countPastDue ?? true;
  const products = new Map((bundle.products ?? []).map((p) => [p.id, p.name]));
  const coupons = new Map<string, StripeCoupon>();
  for (const raw of bundle.coupons ?? []) {
    const r = CouponSchema.safeParse(raw);
    if (r.success) coupons.set(r.data.id, r.data);
  }
  const customers = new Map<string, CustomerInfo>();
  const addCustomer = (c: StripeCustomer) => {
    customers.set(c.id, {
      id: c.id,
      name: c.name || c.email || c.id,
      email: c.email ?? null,
      country: c.address?.country ?? null,
    });
  };
  for (const raw of bundle.customers ?? []) {
    const r = CustomerSchema.safeParse(raw);
    if (r.success) addCustomer(r.data);
  }

  const segments: Segment[] = [];
  const subscriptions: SubscriptionInfo[] = [];
  const endedAtBySub = new Map<string, number | null>();
  let invalid = 0;
  let partial = 0;
  const missingCoupons = new Set<string>();

  for (const raw of bundle.subscriptions) {
    const parsed = SubscriptionSchema.safeParse(raw);
    if (!parsed.success) {
      invalid++;
      continue;
    }
    const sub = parsed.data;
    const customerId = customerIdOf(sub.customer)!;
    if (typeof sub.customer === 'object') addCustomer(sub.customer);
    else if (!customers.has(customerId)) customers.set(customerId, { id: customerId, name: customerId, email: null, country: null });

    const base = subscriptionBase(sub, products);
    if (base.partial) partial++;
    const startedAt = sec(sub.start_date ?? sub.created)!;
    const trialEnd = sec(sub.trial_end);
    const endedAt = sec(sub.ended_at);
    const canceledAt = sec(sub.canceled_at);
    const cancelAt = !endedAt && (sub.cancel_at || sub.cancel_at_period_end)
      ? sec(sub.cancel_at) ?? sec(sub.items.data[0]?.current_period_end ?? sub.current_period_end)
      : null;

    // When did this subscription start / stop paying?
    const payFrom = Math.max(startedAt, trialEnd ?? 0);
    let payTo: number | null = endedAt;
    if (payTo == null) {
      if (sub.status === 'canceled') payTo = canceledAt ?? now;
      else if (sub.status === 'unpaid' || sub.status === 'paused' || (sub.status === 'past_due' && !countPastDue)) {
        payTo = periodStartOf(sub) ?? canceledAt ?? now;
      }
    }
    endedAtBySub.set(sub.id, payTo);

    // Discount windows (2025+ `discounts` objects, or legacy single `discount`).
    const discountObjs: StripeDiscount[] = (sub.discounts ?? []).filter((d): d is StripeDiscount => typeof d === 'object');
    if (!discountObjs.length && sub.discount) discountObjs.push(sub.discount);
    const windows: CouponWindow[] = [];
    for (const d of discountObjs) {
      const ref = couponRef(d);
      const coupon = typeof ref === 'string' ? coupons.get(ref) : ref;
      if (!coupon) {
        if (typeof ref === 'string') missingCoupons.add(ref);
        continue;
      }
      windows.push({ coupon, start: sec(d.start), end: sec(d.end) });
    }

    const convert = (minor: number) => fx.convert(toMajor(minor, base.currency), base.currency);
    const listMrr = convert(base.minor);
    if (listMrr == null) continue; // missing FX rate, reported once below

    let mrrNow = 0;
    if (!NEVER_PAID.has(sub.status) && (payTo == null || payTo > payFrom)) {
      for (const piece of discountedPieces(base.minor, base.currency, payFrom, payTo, windows)) {
        const mrr = convert(piece.minor) ?? 0;
        if (mrr <= 0) continue;
        segments.push({ customerId, subscriptionId: sub.id, from: piece.from, to: piece.to, mrr, plan: base.plan });
        if (piece.from <= now && (piece.to == null || piece.to > now)) mrrNow += mrr;
      }
    }

    subscriptions.push({
      id: sub.id,
      customerId,
      status: sub.status,
      plan: base.plan,
      currency: base.currency,
      mrrNow,
      listMrr,
      partial: base.partial,
      startedAt,
      trialEnd,
      cancelAt,
      canceledAt,
      endedAt,
      cancelFeedback: sub.cancellation_details?.feedback ?? null,
      cancelReason: sub.cancellation_details?.reason ?? null,
    });
  }

  let finalSegments = segments;
  let source = opts.source ?? 'stripe:subscriptions';
  if (opts.history === 'invoices') {
    if (!bundle.invoices) warnings.push('Invoice history requested but the bundle has no invoices; using subscriptions only.');
    else {
      const since = bundle.invoicesSince ?? 0;
      const overlay = invoiceSegments(bundle.invoices, { fx, now, endedAtBySub, subscriptions, customers, warnings });
      finalSegments = spliceSegments(segments, overlay, since);
      source = opts.source ?? 'stripe:invoices';
    }
  }

  if (invalid) warnings.push(`${invalid} subscription object(s) could not be read and were skipped.`);
  if (partial) warnings.push(`${partial} subscription(s) have metered or unexpanded tiered prices: their usage-based part is not in MRR.`);
  if (missingCoupons.size) warnings.push(`Coupon(s) not found: ${[...missingCoupons].slice(0, 5).join(', ')}. Their discounts were ignored.`);
  if (fx.missing.size) {
    warnings.push(`No FX rate for ${[...fx.missing].map((c) => c.toUpperCase()).join(', ')}: those subscriptions are excluded. Set FX_RATES (e.g. EUR=1.08).`);
  }

  return {
    source,
    currency: opts.currency.toLowerCase(),
    fetchedAt: bundle.fetchedAt ?? now,
    livemode: bundle.livemode ?? null,
    customers,
    segments: finalSegments,
    subscriptions,
    warnings,
  };
}

interface InvoiceCtx {
  fx: FxConverter;
  now: number;
  endedAtBySub: Map<string, number | null>;
  subscriptions: SubscriptionInfo[];
  customers: Map<string, CustomerInfo>;
  warnings: string[];
}

/** Segments from billed recurring invoice lines: exact amounts after discounts, as the customer paid them. */
function invoiceSegments(rawInvoices: unknown[], ctx: InvoiceCtx): Segment[] {
  const out: Segment[] = [];
  const planBySub = new Map(ctx.subscriptions.map((s) => [s.id, s.plan]));
  const lastBySub = new Map<string, Segment[]>();
  let skipped = 0;
  for (const raw of rawInvoices) {
    const r = InvoiceSchema.safeParse(raw);
    if (!r.success) {
      skipped++;
      continue;
    }
    const inv: StripeInvoice = r.data;
    if (inv.status !== 'paid' && inv.status !== 'open') continue; // drafts, voids and write-offs are not revenue
    const customerId = customerIdOf(inv.customer);
    if (!customerId) continue;
    if (!ctx.customers.has(customerId)) {
      ctx.customers.set(customerId, { id: customerId, name: inv.customer_name || inv.customer_email || customerId, email: inv.customer_email ?? null, country: null });
    }
    const invSub = inv.subscription ?? inv.parent?.subscription_details?.subscription ?? null;
    const invSubId = invSub ? (typeof invSub === 'string' ? invSub : invSub.id) : null;
    for (const line of inv.lines.data) {
      const monthlyMinor = lineMonthly(line);
      if (monthlyMinor == null || !line.period) continue;
      const currency = (line.currency ?? inv.currency).toLowerCase();
      const mrr = ctx.fx.convert(toMajor(monthlyMinor, currency), currency);
      if (mrr == null || mrr <= 0) continue;
      const subId = lineSubscriptionId(line) ?? invSubId ?? `inv:${inv.id}`;
      const ended = ctx.endedAtBySub.get(subId) ?? null;
      const from = line.period.start * 1000;
      let to = line.period.end * 1000;
      if (ended != null && ended < to) to = ended;
      if (to <= from) continue;
      const price = priceOf(line);
      const seg: Segment = { customerId, subscriptionId: subId, from, to, mrr, plan: planBySub.get(subId) ?? price?.nickname ?? line.description ?? 'Subscription' };
      out.push(seg);
      const list = lastBySub.get(subId) ?? [];
      list.push(seg);
      lastBySub.set(subId, list);
    }
  }
  // An upgrade that resets the billing anchor bills a new period that overlaps the old one: the newer
  // period replaces the older one from its start (lines sharing a start are parallel items, kept).
  for (const segs of lastBySub.values()) {
    const starts = [...new Set(segs.map((s) => s.from))].sort((a, b) => a - b);
    for (const start of starts) {
      for (const s of segs) if (s.from < start && (s.to ?? Infinity) > start) s.to = start;
    }
  }
  // A live subscription whose renewal invoice is still a draft would show a false gap: keep its latest
  // billed segments running until Stripe ends the subscription.
  for (const [subId, segs] of lastBySub) {
    if (!ctx.endedAtBySub.has(subId) || ctx.endedAtBySub.get(subId) != null) continue;
    const lastEnd = Math.max(...segs.map((s) => s.to ?? Infinity));
    for (const s of segs) if (s.to === lastEnd) s.to = null;
  }
  if (skipped) ctx.warnings.push(`${skipped} invoice object(s) could not be read and were skipped.`);
  return out;
}

export interface FetchOptions {
  history?: 'subscriptions' | 'invoices';
  /** Epoch ms: oldest invoice to fetch (invoice history only). */
  invoicesSince?: number;
  onProgress?: (msg: string) => void;
}

/** Pull everything the report needs from the Stripe API (read-only). */
export async function fetchStripeBundle(client: StripeClient, opts: FetchOptions = {}): Promise<StripeBundle> {
  const log = opts.onProgress ?? (() => {});
  const fetchedAt = Date.now();
  const subscriptions = await client.listAll<Record<string, unknown>>(
    '/v1/subscriptions',
    { status: 'all', expand: ['data.customer', 'data.discounts'] },
    { onPage: (n) => log(`subscriptions: ${n}`) },
  );
  const products = (await client.listAll<{ id: string; name: string }>('/v1/products', {}, { onPage: (n) => log(`products: ${n}`) })).map((p) => ({ id: p.id, name: p.name }));

  // Tiered prices: list responses never include tiers, so fetch each tiered price once with tiers expanded.
  const tiered = new Map<string, Record<string, unknown>>();
  for (const sub of subscriptions) {
    for (const item of ((sub.items as { data?: Record<string, unknown>[] })?.data ?? [])) {
      const price = item.price as Record<string, unknown> | undefined;
      if (price?.billing_scheme === 'tiered' && !price.tiers && typeof price.id === 'string') tiered.set(price.id, price);
    }
  }
  for (const id of tiered.keys()) {
    const full = await client.get<Record<string, unknown>>(`/v1/prices/${id}`, { expand: ['tiers'] });
    tiered.set(id, full);
  }
  if (tiered.size) {
    for (const sub of subscriptions) {
      for (const item of ((sub.items as { data?: Record<string, unknown>[] })?.data ?? [])) {
        const price = item.price as Record<string, unknown> | undefined;
        const full = price && typeof price.id === 'string' ? tiered.get(price.id) : undefined;
        if (full?.tiers) item.price = { ...price, tiers: full.tiers };
      }
    }
  }

  // Coupons referenced by id only (2025+ API puts them under discount.source.coupon as a string).
  const couponIds = new Set<string>();
  for (const sub of subscriptions) {
    const ds = [...((sub.discounts as unknown[]) ?? []), sub.discount].filter((d) => d && typeof d === 'object') as StripeDiscount[];
    for (const d of ds) {
      const ref = d.coupon ?? d.source?.coupon;
      if (typeof ref === 'string') couponIds.add(ref);
    }
  }
  const coupons: unknown[] = [];
  for (const id of couponIds) {
    try {
      coupons.push(await client.get(`/v1/coupons/${encodeURIComponent(id)}`));
    } catch {
      /* deleted coupon: reported as missing by the builder */
    }
  }

  const bundle: StripeBundle = { kind: 'stripe-bundle', fetchedAt, livemode: client.livemode, subscriptions, products, coupons };

  if (opts.history === 'invoices') {
    const since = opts.invoicesSince ?? fetchedAt - 400 * 86_400_000;
    const invoices = await client.listAll<Record<string, unknown>>(
      '/v1/invoices',
      { 'created[gte]': Math.floor(since / 1000) },
      { onPage: (n) => log(`invoices: ${n}`) },
    );
    // Invoices with more than 10 lines are truncated in list responses: fetch the rest.
    for (const inv of invoices) {
      const lines = inv.lines as { data: unknown[]; has_more?: boolean } | undefined;
      if (lines?.has_more && typeof inv.id === 'string') {
        const all = await client.listAll(`/v1/invoices/${inv.id}/lines`);
        inv.lines = { ...lines, data: all.filter((l) => InvoiceLineSchema.safeParse(l).success), has_more: false };
      }
    }
    bundle.invoices = invoices;
    bundle.invoicesSince = since;
  }
  return bundle;
}
