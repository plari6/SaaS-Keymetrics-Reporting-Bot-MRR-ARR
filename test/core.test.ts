// Periods, MRR math and the metrics engine.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Segment } from '../src/dataset.ts';
import { spliceSegments } from '../src/dataset.ts';
import { computePeriod, MrrIndex } from '../src/metrics.ts';
import { formatMoney, FxConverter, parseFxRates, toMajor } from '../src/money.ts';
import { applyCoupons, discountedPieces, lineMonthly, monthlyAmount, periodAmount } from '../src/stripe/mrr.ts';
import type { StripeCoupon, StripeInvoiceLine, StripePrice } from '../src/stripe/schemas.ts';
import { monthPeriod, previousPeriod, resolvePeriod, trailingMonths, zonedMidnight } from '../src/time.ts';
import { NOW, utc } from './helpers.ts';

describe('time', () => {
  it('month boundaries follow the founder timezone across DST', () => {
    const p = monthPeriod(2026, 3, 'America/New_York'); // DST starts 8 March
    assert.equal(new Date(p.start).toISOString(), '2026-03-01T05:00:00.000Z');
    assert.equal(new Date(p.end).toISOString(), '2026-04-01T04:00:00.000Z');
    assert.equal(new Date(zonedMidnight(2026, 11, 1, 'Europe/Berlin')).toISOString(), '2026-10-31T23:00:00.000Z');
  });

  it('resolves period specs relative to now', () => {
    assert.equal(resolvePeriod('month', NOW, 'UTC').key, '2026-11');
    assert.equal(resolvePeriod('2026-02', NOW, 'UTC').label, 'February 2026');
    const w = resolvePeriod('week', NOW, 'UTC'); // NOW is a Tuesday
    assert.equal(new Date(w.start).toISOString().slice(0, 10), '2026-11-23');
    assert.equal(w.key, '2026-W48');
    const mtd = resolvePeriod('mtd', NOW, 'UTC');
    assert.equal(mtd.start, utc(2026, 12, 1));
    assert.equal(mtd.end, utc(2026, 12, 2));
    const r = resolvePeriod('2026-01-01..2026-03-31', NOW, 'UTC');
    assert.equal(r.end, utc(2026, 4, 1));
    assert.throws(() => resolvePeriod('2026-13', NOW, 'UTC'));
    assert.throws(() => resolvePeriod('soon', NOW, 'UTC'));
  });

  it('previous period and trailing months', () => {
    assert.equal(previousPeriod(monthPeriod(2026, 1, 'UTC')).key, '2025-12');
    const w = resolvePeriod('week', utc(2026, 3, 11), 'America/New_York'); // week of 2-8 March, DST inside
    const prev = previousPeriod(w);
    assert.equal(new Date(prev.start).toISOString(), '2026-02-23T05:00:00.000Z');
    assert.deepEqual(trailingMonths(NOW, 3, 'UTC').map((m) => m.key), ['2026-10', '2026-11', '2026-12']);
  });
});

describe('money', () => {
  it('handles zero-decimal currencies, FX and formatting', () => {
    assert.equal(toMajor(1000, 'jpy'), 1000);
    assert.equal(toMajor(1000, 'usd'), 10);
    assert.deepEqual(parseFxRates('EUR=1.08, gbp=1.27'), { eur: 1.08, gbp: 1.27 });
    assert.throws(() => parseFxRates('EUR=abc'));
    const fx = new FxConverter('usd', { eur: 2 });
    assert.equal(fx.convert(10, 'EUR'), 20);
    assert.equal(fx.convert(10, 'cad'), null);
    assert.deepEqual([...fx.missing], ['cad']);
    assert.equal(formatMoney(1234.5, 'usd'), '$1,235');
    assert.equal(formatMoney(-29, 'usd', { sign: true }), '-$29.00');
    assert.equal(formatMoney(29, 'usd', { sign: true }), '+$29.00');
  });
});

describe('MRR math', () => {
  const price = (o: Partial<StripePrice>): StripePrice => ({ id: 'p', currency: 'usd', unit_amount: 1000, recurring: { interval: 'month', interval_count: 1 }, ...o }) as StripePrice;

  it('normalizes intervals to monthly', () => {
    assert.equal(monthlyAmount(price({ unit_amount: 120000, recurring: { interval: 'year', interval_count: 1 } })), 10000);
    assert.equal(monthlyAmount(price({ unit_amount: 30000, recurring: { interval: 'month', interval_count: 3 } })), 10000);
    assert.equal(Math.round(monthlyAmount(price({ unit_amount: 1200, recurring: { interval: 'week', interval_count: 1 } }))!), 5200);
    assert.equal(monthlyAmount(price({ recurring: null })), 0); // one-time
    assert.equal(monthlyAmount(price({ recurring: { interval: 'month', usage_type: 'metered' } })), null);
    assert.equal(monthlyAmount(price({}), 3), 3000);
  });

  it('prices graduated and volume tiers', () => {
    const tiers = [{ up_to: 10, unit_amount: 1000 }, { up_to: null, unit_amount: 500 }];
    assert.equal(periodAmount(price({ billing_scheme: 'tiered', tiers_mode: 'graduated', tiers }), 15), 12500);
    assert.equal(periodAmount(price({ billing_scheme: 'tiered', tiers_mode: 'volume', tiers }), 15), 7500);
    assert.equal(periodAmount(price({ billing_scheme: 'tiered', tiers_mode: 'volume', tiers: null }), 15), null);
  });

  it('applies recurring coupons only', () => {
    const c = (o: Partial<StripeCoupon>): StripeCoupon => ({ id: 'c', duration: 'forever', ...o }) as StripeCoupon;
    assert.equal(applyCoupons(10000, 'usd', [c({ percent_off: 20 })]), 8000);
    assert.equal(applyCoupons(10000, 'usd', [c({ amount_off: 2500, currency: 'usd' })]), 7500);
    assert.equal(applyCoupons(10000, 'usd', [c({ amount_off: 2500, currency: 'eur' })]), 10000);
    assert.equal(applyCoupons(10000, 'usd', [c({ percent_off: 50, duration: 'once' })]), 10000);
    assert.equal(applyCoupons(1000, 'usd', [c({ amount_off: 5000 })]), 0);
  });

  it('splits a subscription into pieces where a repeating coupon ends', () => {
    const coupon = { id: 'W50', duration: 'repeating', percent_off: 50 } as StripeCoupon;
    const pieces = discountedPieces(10000, 'usd', 0, null, [{ coupon, start: 0, end: 1000 }]);
    assert.deepEqual(pieces, [{ from: 0, to: 1000, minor: 5000 }, { from: 1000, to: null, minor: 10000 }]);
  });

  it('reads invoice lines: skips prorations, subtracts discounts, works with 2025+ shape', () => {
    const base = { id: 'il', amount: 10000, period: { start: 0, end: 30 * 86400 } };
    assert.equal(lineMonthly({ ...base, type: 'subscription', discount_amounts: [{ amount: 2000 }] } as StripeInvoiceLine), 8000);
    assert.equal(lineMonthly({ ...base, type: 'subscription', proration: true } as StripeInvoiceLine), null);
    assert.equal(lineMonthly({ ...base, type: 'invoiceitem' } as StripeInvoiceLine), null);
    const annual = { ...base, amount: 120000, period: { start: 0, end: 365 * 86400 }, parent: { type: 'subscription_item_details', subscription_item_details: { proration: false } } };
    assert.equal(lineMonthly(annual as StripeInvoiceLine), 10000);
  });
});

describe('metrics engine', () => {
  const nov = monthPeriod(2026, 11, 'UTC');
  const seg = (customerId: string, from: number, to: number | null, mrr: number): Segment => ({ customerId, subscriptionId: `sub_${customerId}_${from}`, from, to, mrr, plan: 'P' });

  it('classifies every movement inside the period', () => {
    const index = new MrrIndex([
      seg('steady', utc(2026, 1, 1), null, 100),
      seg('upgrader', utc(2026, 1, 1), utc(2026, 11, 10), 100),
      seg('upgrader', utc(2026, 11, 10), null, 250),
      seg('downgrader', utc(2026, 1, 1), utc(2026, 11, 5), 200),
      seg('downgrader', utc(2026, 11, 5), null, 50),
      seg('churner', utc(2026, 1, 1), utc(2026, 11, 20), 300),
      seg('newbie', utc(2026, 11, 3), null, 80),
      seg('blip', utc(2026, 11, 4), utc(2026, 11, 25), 40), // new and churned in the same month
      seg('comeback', utc(2026, 1, 1), utc(2026, 5, 1), 60),
      seg('comeback', utc(2026, 11, 15), null, 70),
      seg('starts-dec', utc(2026, 12, 1), null, 999), // boundary: belongs to December
    ]);
    const m = computePeriod(index, nov);
    assert.equal(m.openingMrr, 700);
    assert.equal(m.openingCustomers, 4);
    assert.deepEqual(m.movements.new, { mrr: 120, customers: 2 });
    assert.deepEqual(m.movements.expansion, { mrr: 150, customers: 1 });
    assert.deepEqual(m.movements.contraction, { mrr: 150, customers: 1 });
    assert.deepEqual(m.movements.churn, { mrr: 340, customers: 2 });
    assert.deepEqual(m.movements.reactivation, { mrr: 70, customers: 1 });
    assert.equal(m.closingMrr, 550);
    assert.equal(m.closingCustomers, 5);
    // opening + movements = closing
    assert.equal(m.openingMrr + m.netNewMrr, m.closingMrr);
    assert.equal(m.churnedCustomers, 1);
    assert.equal(m.customerChurnRate, 1 / 4);
    assert.equal(m.nrr, (100 + 250 + 50 + 0) / 700);
    assert.equal(m.grr, (100 + 100 + 50 + 0) / 700);
    assert.equal(m.grossMrrChurnRate, (340 + 150) / 700);
    assert.equal(m.netMrrChurnRate, (340 + 150 - 150) / 700);
    assert.equal(m.quickRatio, (120 + 150 + 70) / (340 + 150));
    assert.equal(m.arpu, 110);
    assert.equal(m.arr, 6600);
  });

  it('handles an empty business without dividing by zero', () => {
    const m = computePeriod(new MrrIndex([]), nov);
    assert.equal(m.closingMrr, 0);
    assert.equal(m.customerChurnRate, null);
    assert.equal(m.quickRatio, null);
    assert.equal(m.growthRate, null);
  });

  it('splices exact history on top of a base without fake movements', () => {
    const base = [seg('a', utc(2026, 1, 1), null, 100)];
    const overlay = [seg('a', utc(2026, 6, 1), utc(2026, 9, 1), 100), seg('a', utc(2026, 9, 1), null, 150)];
    const out = spliceSegments(base, overlay, utc(2026, 7, 1));
    const m = computePeriod(new MrrIndex(out), monthPeriod(2026, 7, 'UTC'));
    assert.equal(m.netNewMrr, 0);
    const sep = computePeriod(new MrrIndex(out), monthPeriod(2026, 9, 'UTC'));
    assert.deepEqual(sep.movements.expansion, { mrr: 50, customers: 1 });
  });
});
