// Test helpers: a fake Stripe API + Slack over `fetch`, and config builders. No network, no keys.
import type { AppConfig, ClientConfig } from '../src/config.ts';
import type { StripeBundle } from '../src/sources/stripe.ts';

export const NOW = Date.UTC(2026, 11, 1, 10, 0, 0); // 2026-12-01 10:00 UTC
export const DAY = 86_400_000;
export const s = (ms: number) => Math.floor(ms / 1000);
export const utc = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d);

export interface SlackCall {
  url: string;
  body: Record<string, unknown>;
}

export interface FakeOptions {
  bundle?: StripeBundle;
  /** Status codes to return (in order) for Slack posts before succeeding. */
  slackStatuses?: { status: number; body?: string; headers?: Record<string, string> }[];
  stripeFailFirst?: number;
  pageSize?: number;
}

/** fetch that serves Stripe list endpoints from a bundle (with real pagination) and records Slack posts. */
export function fakeFetch(opts: FakeOptions = {}) {
  const slack: SlackCall[] = [];
  const stripeCalls: string[] = [];
  const slackQueue = [...(opts.slackStatuses ?? [])];
  let stripeFails = opts.stripeFailFirst ?? 0;
  const bundle = opts.bundle ?? { subscriptions: [] };

  const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });

  const page = (all: { id: string }[], url: URL) => {
    const limit = Math.min(Number(url.searchParams.get('limit') ?? 10), opts.pageSize ?? 100);
    const after = url.searchParams.get('starting_after');
    const start = after ? all.findIndex((x) => x.id === after) + 1 : 0;
    const data = all.slice(start, start + limit);
    return json({ object: 'list', data, has_more: start + limit < all.length });
  };

  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname === 'hooks.slack.com') {
      slack.push({ url: url.href, body: JSON.parse(String(init?.body ?? '{}')) });
      const next = slackQueue.shift();
      if (next) return new Response(next.body ?? '', { status: next.status, headers: next.headers });
      return new Response('ok', { status: 200 });
    }
    if (url.hostname === 'api.stripe.com') {
      stripeCalls.push(`${url.pathname}${url.search}`);
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      if (!auth.startsWith('Bearer sk_test_') && !auth.startsWith('Bearer rk_test_')) {
        return json({ error: { message: 'Invalid API Key provided', type: 'invalid_request_error' } }, 401);
      }
      if (stripeFails > 0) {
        stripeFails--;
        return json({ error: { message: 'Too many requests', type: 'rate_limit_error' } }, 429);
      }
      const p = url.pathname;
      if (p === '/v1/subscriptions') return page(bundle.subscriptions as { id: string }[], url);
      if (p === '/v1/products') return page((bundle.products ?? []) as { id: string }[], url);
      if (p === '/v1/invoices') {
        const gte = Number(url.searchParams.get('created[gte]') ?? 0);
        return page(((bundle.invoices ?? []) as { id: string; created: number }[]).filter((i) => i.created >= gte), url);
      }
      const coupon = /^\/v1\/coupons\/(.+)$/.exec(p);
      if (coupon) {
        const c = (bundle.coupons ?? []).find((x) => (x as { id: string }).id === decodeURIComponent(coupon[1]!));
        return c ? json(c) : json({ error: { message: 'No such coupon' } }, 404);
      }
      const price = /^\/v1\/prices\/(.+)$/.exec(p);
      if (price) {
        const tiers = [
          { up_to: 10, unit_amount: 1000, flat_amount: null },
          { up_to: null, unit_amount: 500, flat_amount: null },
        ];
        return json({ id: price[1], object: 'price', currency: 'usd', billing_scheme: 'tiered', tiers_mode: 'graduated', tiers, recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' } });
      }
      return json({ error: { message: `unknown path ${p}` } }, 404);
    }
    throw new TypeError(`fetch failed: unexpected host ${url.hostname}`);
  }) as typeof fetch;

  return { fetch: impl, slack, stripeCalls };
}

export function clientConfig(over: Partial<ClientConfig> = {}): ClientConfig {
  return {
    name: null,
    stripeKey: 'sk_test_123',
    stripeApiVersion: null,
    slackWebhooks: ['https://hooks.slack.com/services/T000/B000/secret'],
    currency: 'usd',
    timezone: 'UTC',
    fxRates: { eur: 1.08 },
    history: 'subscriptions',
    countPastDue: true,
    grossMargin: 1,
    trendMonths: 12,
    slackTeamIds: [],
    slackChannelIds: [],
    schedules: { monthly: '0 9 1 * *', weekly: null, daily: null },
    ...over,
  };
}

export function appConfig(over: Partial<AppConfig> = {}, clients: ClientConfig[] = [clientConfig()]): AppConfig {
  return {
    dataDir: ':memory:',
    port: 0,
    apiToken: 'test-token',
    slackSigningSecrets: ['slack-secret'],
    aiInsights: 'off',
    cacheTtlMs: 60_000,
    clients,
    clientsFile: null,
    ...over,
  };
}

/** Minimal Stripe subscription object. */
export function sub(o: {
  id: string;
  customer: string;
  amount: number;
  interval?: 'month' | 'year' | 'week';
  start: number;
  status?: string;
  ended?: number | null;
  trialEnd?: number | null;
  quantity?: number;
  currency?: string;
  cancelAtPeriodEnd?: boolean;
  periodStart?: number;
  periodEnd?: number;
  discounts?: unknown[];
  feedback?: string | null;
  reason?: string | null;
}): Record<string, unknown> {
  const currency = o.currency ?? 'usd';
  return {
    id: o.id,
    object: 'subscription',
    customer: { id: o.customer, object: 'customer', name: `Customer ${o.customer}`, email: `${o.customer}@example.com` },
    status: o.status ?? (o.ended ? 'canceled' : 'active'),
    currency,
    created: s(o.start),
    start_date: s(o.start),
    trial_end: o.trialEnd ? s(o.trialEnd) : null,
    ended_at: o.ended ? s(o.ended) : null,
    canceled_at: o.ended ? s(o.ended) : null,
    cancel_at: null,
    cancel_at_period_end: o.cancelAtPeriodEnd ?? false,
    items: {
      data: [
        {
          id: `si_${o.id}`,
          quantity: o.quantity ?? 1,
          current_period_start: o.periodStart ? s(o.periodStart) : s(o.start),
          current_period_end: o.periodEnd ? s(o.periodEnd) : s(o.start + 30 * DAY),
          price: { id: `price_${o.amount}_${o.interval ?? 'month'}`, currency, unit_amount: o.amount, billing_scheme: 'per_unit', product: 'prod_x', recurring: { interval: o.interval ?? 'month', interval_count: 1, usage_type: 'licensed' } },
        },
      ],
    },
    discounts: o.discounts ?? [],
    cancellation_details: { reason: o.reason ?? null, feedback: o.feedback ?? null },
  };
}
