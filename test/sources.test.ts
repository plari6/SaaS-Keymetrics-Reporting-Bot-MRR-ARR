// Stripe -> Dataset: statuses, trials, discounts, FX, invoice history, the API client and the demo data.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computePeriod, MrrIndex } from '../src/metrics.ts';
import { FxConverter } from '../src/money.ts';
import { buildReport } from '../src/report.ts';
import { generateDemoBundle } from '../src/sources/demo.ts';
import { buildDataset, fetchStripeBundle, type StripeBundle } from '../src/sources/stripe.ts';
import { createStripeClient, StripeApiError } from '../src/stripe/client.ts';
import { monthPeriod, resolvePeriod } from '../src/time.ts';
import { DAY, fakeFetch, NOW, s, sub, utc } from './helpers.ts';

const build = (bundle: StripeBundle, over: Partial<Parameters<typeof buildDataset>[1]> = {}) =>
  buildDataset(bundle, { currency: 'usd', fx: new FxConverter('usd', { eur: 1.1 }), now: NOW, ...over });

describe('subscriptions -> segments', () => {
  it('counts paying subscriptions and applies status rules', () => {
    const ds = build({
      subscriptions: [
        sub({ id: 's1', customer: 'c1', amount: 10000, start: utc(2026, 1, 10) }),
        sub({ id: 's2', customer: 'c2', amount: 120000, interval: 'year', start: utc(2026, 2, 1) }),
        sub({ id: 's3', customer: 'c3', amount: 5000, start: utc(2026, 11, 20), trialEnd: utc(2026, 12, 4), status: 'trialing' }),
        sub({ id: 's4', customer: 'c4', amount: 5000, start: utc(2026, 3, 1), ended: utc(2026, 9, 15) }),
        sub({ id: 's5', customer: 'c5', amount: 7000, start: utc(2026, 3, 1), status: 'past_due' }),
        sub({ id: 's6', customer: 'c6', amount: 7000, start: utc(2026, 3, 1), status: 'unpaid', periodStart: utc(2026, 11, 1) }),
        sub({ id: 's7', customer: 'c7', amount: 9900, start: utc(2026, 11, 28), status: 'incomplete' }),
        sub({ id: 's8', customer: 'c8', amount: 1000, start: utc(2026, 4, 1), currency: 'eur' }),
      ],
    });
    const idx = new MrrIndex(ds.segments);
    assert.equal(idx.valueAt('c1', NOW), 100);
    assert.equal(idx.valueAt('c2', NOW), 100);
    assert.equal(idx.valueAt('c3', NOW), 0, 'trial is not MRR yet');
    assert.equal(idx.valueAt('c3', utc(2026, 12, 5)), 50, 'trial converts at trial_end');
    assert.equal(idx.valueAt('c4', NOW), 0);
    assert.equal(idx.valueAt('c4', utc(2026, 9, 1)), 50);
    assert.equal(idx.valueAt('c5', NOW), 70, 'past_due counts by default');
    assert.equal(idx.valueAt('c6', NOW), 0, 'unpaid stops at the current period start');
    assert.equal(idx.valueAt('c6', utc(2026, 10, 15)), 70);
    assert.equal(idx.valueAt('c7', NOW), 0, 'incomplete never paid');
    assert.ok(Math.abs(idx.valueAt('c8', NOW) - 11) < 1e-9, 'EUR converted');
    const pastDueOff = build({ subscriptions: [sub({ id: 's5', customer: 'c5', amount: 7000, start: utc(2026, 3, 1), status: 'past_due', periodStart: utc(2026, 11, 20) })] }, { countPastDue: false });
    assert.equal(new MrrIndex(pastDueOff.segments).valueAt('c5', NOW), 0);
  });

  it('applies discounts in both API shapes and warns about what it cannot price', () => {
    const ds = build({
      coupons: [{ id: 'HALF', object: 'coupon', percent_off: 50, duration: 'repeating', duration_in_months: 3 }],
      subscriptions: [
        // 2025-09+ shape: coupon id under source
        sub({ id: 's1', customer: 'c1', amount: 10000, start: utc(2026, 9, 1), discounts: [{ id: 'di1', source: { coupon: 'HALF', type: 'coupon' }, start: s(utc(2026, 9, 1)), end: s(utc(2026, 12, 1)) }] }),
        // legacy: expanded coupon object
        sub({ id: 's2', customer: 'c2', amount: 10000, start: utc(2026, 9, 1), discounts: [{ id: 'di2', coupon: { id: 'F20', percent_off: 20, duration: 'forever' }, start: s(utc(2026, 9, 1)), end: null }] }),
        sub({ id: 's3', customer: 'c3', amount: 10000, start: utc(2026, 9, 1), discounts: [{ id: 'di3', source: { coupon: 'GONE' }, start: s(utc(2026, 9, 1)) }] }),
        sub({ id: 's4', customer: 'c4', amount: 10000, start: utc(2026, 9, 1), currency: 'cad' }),
        { id: 'broken', status: 'active' },
      ],
    });
    const idx = new MrrIndex(ds.segments);
    assert.equal(idx.valueAt('c1', utc(2026, 10, 1)), 50);
    assert.equal(idx.valueAt('c1', NOW), 100, 'repeating coupon ended 1 Dec');
    const dec = computePeriod(idx, monthPeriod(2026, 12, 'UTC'));
    assert.deepEqual(dec.movements.expansion, { mrr: 50, customers: 1 });
    assert.equal(idx.valueAt('c2', NOW), 80);
    assert.equal(idx.valueAt('c3', NOW), 100);
    assert.equal(idx.valueAt('c4', NOW), 0);
    const w = ds.warnings.join('\n');
    assert.match(w, /GONE/);
    assert.match(w, /No FX rate for CAD/);
    assert.match(w, /1 subscription object/);
  });

  it('uses invoice history for upgrades the subscription no longer shows', () => {
    const start = utc(2026, 8, 1);
    const inv = (id: string, from: number, to: number, amount: number, extra: Record<string, unknown> = {}) => ({
      id, customer: 'c1', currency: 'usd', created: s(from), status: 'paid', subscription: 's1',
      lines: { data: [{ id: `l_${id}`, amount, type: 'subscription', subscription: 's1', period: { start: s(from), end: s(to) }, ...extra }] },
    });
    const bundle: StripeBundle = {
      subscriptions: [sub({ id: 's1', customer: 'c1', amount: 20000, start })], // now on $200
      invoices: [
        inv('i1', start, utc(2026, 9, 1), 10000),
        inv('i2', utc(2026, 9, 1), utc(2026, 10, 1), 10000),
        inv('i2b', utc(2026, 9, 15), utc(2026, 10, 1), 5000, { proration: true }),
        inv('i3', utc(2026, 10, 1), utc(2026, 11, 1), 20000),
        { ...inv('i4', utc(2026, 11, 1), utc(2026, 12, 1), 20000), status: 'void' },
        inv('i5', utc(2026, 11, 1), utc(2026, 12, 1), 20000),
      ],
      invoicesSince: 0,
    };
    const subsOnly = new MrrIndex(build(bundle).segments);
    assert.equal(computePeriod(subsOnly, monthPeriod(2026, 10, 'UTC')).movements.expansion.mrr, 0);
    const ds = build(bundle, { history: 'invoices' });
    assert.equal(ds.source, 'stripe:invoices');
    const idx = new MrrIndex(ds.segments);
    const oct = computePeriod(idx, monthPeriod(2026, 10, 'UTC'));
    assert.deepEqual(oct.movements.expansion, { mrr: 100, customers: 1 });
    assert.equal(idx.valueAt('c1', NOW), 200, 'live subscription keeps running past its last billed period');
  });

  it('does not double count when an upgrade resets the billing anchor', () => {
    const bundle: StripeBundle = {
      subscriptions: [sub({ id: 's1', customer: 'c1', amount: 30000, start: utc(2026, 9, 1) })],
      invoices: [
        { id: 'a', customer: 'c1', currency: 'usd', created: s(utc(2026, 9, 1)), status: 'paid', lines: { data: [{ id: 'la', amount: 10000, type: 'subscription', subscription: 's1', period: { start: s(utc(2026, 9, 1)), end: s(utc(2026, 10, 1)) } }] } },
        { id: 'b', customer: 'c1', currency: 'usd', created: s(utc(2026, 9, 15)), status: 'paid', lines: { data: [{ id: 'lb', amount: 30000, type: 'subscription', subscription: 's1', period: { start: s(utc(2026, 9, 15)), end: s(utc(2026, 10, 15)) } }] } },
      ],
      invoicesSince: 0,
    };
    const idx = new MrrIndex(build(bundle, { history: 'invoices' }).segments);
    assert.equal(idx.valueAt('c1', utc(2026, 9, 20)), 300);
  });
});

describe('Stripe API client', () => {
  it('paginates, retries 429, expands tiered prices and resolves coupon ids', async () => {
    const tiered = sub({ id: 'st', customer: 'ct', amount: 0, start: utc(2026, 1, 1), quantity: 15 });
    const item = (tiered.items as { data: Record<string, unknown>[] }).data[0]!;
    item.price = { id: 'price_tiered', currency: 'usd', billing_scheme: 'tiered', tiers_mode: 'graduated', recurring: { interval: 'month' } };
    const bundle: StripeBundle = {
      subscriptions: [
        ...Array.from({ length: 7 }, (_, i) => sub({ id: `s${i}`, customer: `c${i}`, amount: 1000, start: utc(2026, 1, 1), discounts: i === 0 ? [{ id: 'd', source: { coupon: 'HALF' }, start: null, end: null }] : [] })),
        tiered,
      ],
      products: [{ id: 'prod_x', name: 'Team plan' }],
      coupons: [{ id: 'HALF', percent_off: 50, duration: 'forever' }],
    };
    const fake = fakeFetch({ bundle, pageSize: 3, stripeFailFirst: 2 });
    const client = createStripeClient({ apiKey: 'rk_test_abc', fetchImpl: fake.fetch, sleep: async () => {} });
    const got = await fetchStripeBundle(client);
    assert.equal(got.subscriptions.length, 8);
    assert.equal(got.livemode, false);
    assert.equal(got.coupons!.length, 1);
    assert.ok(fake.stripeCalls.some((c) => c.startsWith('/v1/prices/price_tiered')));
    assert.ok(fake.stripeCalls.some((c) => c.includes('starting_after=s2')), 'paginated');
    const ds = build(got);
    const idx = new MrrIndex(ds.segments);
    assert.equal(idx.valueAt('c0', NOW), 5);
    assert.equal(idx.valueAt('ct', NOW), 125, 'graduated: 10 x $10 + 5 x $5');
    assert.equal(ds.subscriptions[1]!.plan, 'Team plan');
  });

  it('fails fast on auth errors without leaking the key', async () => {
    const fake = fakeFetch();
    const client = createStripeClient({ apiKey: 'sk_live_supersecret', fetchImpl: fake.fetch, sleep: async () => {} });
    await assert.rejects(client.get('/v1/subscriptions'), (err: StripeApiError) => err.status === 401 && !err.message.includes('supersecret'));
    assert.equal(fake.stripeCalls.length, 1);
    assert.throws(() => createStripeClient({ apiKey: 'pk_test_x' }));
  });
});

describe('demo data', () => {
  it('is deterministic and every month reconciles (opening + movements = closing)', () => {
    const a = generateDemoBundle({ now: NOW });
    const b = generateDemoBundle({ now: NOW });
    assert.deepEqual(a, b);
    for (const history of ['subscriptions', 'invoices'] as const) {
      const ds = build(a, { history });
      const r = buildReport(ds, resolvePeriod('month', NOW, 'UTC'), { now: NOW });
      assert.ok(r.current.closingMrr > 10_000);
      assert.ok(r.atRisk.pastDue.count > 0 && r.atRisk.scheduled.count > 0 && r.atRisk.trials.count > 0);
      const idx = new MrrIndex(ds.segments);
      for (const t of r.trend) {
        const m = computePeriod(idx, { ...resolvePeriod(t.key, NOW, 'UTC'), end: Math.min(resolvePeriod(t.key, NOW, 'UTC').end, NOW) });
        assert.ok(Math.abs(m.openingMrr + m.netNewMrr - m.closingMrr) < 0.05, `${history} ${t.key} reconciles`);
      }
    }
    // Both history modes agree on today's MRR.
    const mrrNow = (h: 'subscriptions' | 'invoices') => new MrrIndex(build(a, { history: h }).segments).totalAt(NOW - DAY).mrr;
    assert.ok(Math.abs(mrrNow('subscriptions') - mrrNow('invoices')) < 0.01);
  });
});
