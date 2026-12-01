// Currency helpers: Stripe minor units -> major units, FX conversion to one reporting currency, formatting.

// https://docs.stripe.com/currencies#zero-decimal
const ZERO_DECIMAL = new Set([
  'bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf',
]);
// Three-decimal currencies (Stripe still expects the last digit to be 0).
const THREE_DECIMAL = new Set(['bhd', 'jod', 'kwd', 'omr', 'tnd']);

export function minorFactor(currency: string): number {
  const c = currency.toLowerCase();
  if (ZERO_DECIMAL.has(c)) return 1;
  if (THREE_DECIMAL.has(c)) return 1000;
  return 100;
}

export function toMajor(minor: number, currency: string): number {
  return minor / minorFactor(currency);
}

/** Rates are "1 unit of X = rate units of the reporting currency". */
export type FxRates = Record<string, number>;

/** Parse "EUR=1.08,GBP=1.27" into { eur: 1.08, gbp: 1.27 }. */
export function parseFxRates(spec: string | undefined): FxRates {
  const out: FxRates = {};
  for (const part of (spec ?? '').split(',')) {
    const [code, value] = part.split('=').map((s) => s.trim());
    if (!code || !value) continue;
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid FX rate "${part}" (expected e.g. EUR=1.08)`);
    out[code.toLowerCase()] = n;
  }
  return out;
}

export class FxConverter {
  readonly base: string;
  readonly rates: FxRates;
  readonly missing = new Set<string>();

  constructor(base: string, rates: FxRates = {}) {
    this.base = base.toLowerCase();
    this.rates = rates;
  }

  /** Convert a major-unit amount to the reporting currency, or null when no rate is known. */
  convert(amount: number, currency: string): number | null {
    const c = currency.toLowerCase();
    if (c === this.base) return amount;
    const rate = this.rates[c];
    if (rate == null) {
      this.missing.add(c);
      return null;
    }
    return amount * rate;
  }
}

export function formatMoney(amount: number, currency: string, opts: { compact?: boolean; sign?: boolean } = {}): string {
  const abs = Math.abs(amount);
  const digits = abs >= 1000 || minorFactor(currency) === 1 ? 0 : 2;
  let body: string;
  try {
    body = new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: currency.toUpperCase(),
      maximumFractionDigits: opts.compact && abs >= 10000 ? 1 : digits,
      minimumFractionDigits: opts.compact && abs >= 10000 ? 0 : digits,
      notation: opts.compact && abs >= 10000 ? 'compact' : 'standard',
    }).format(abs);
  } catch {
    body = `${abs.toFixed(digits)} ${currency.toUpperCase()}`;
  }
  const neg = amount < 0 && Math.round(abs * 100) !== 0;
  if (neg) return `-${body}`;
  return opts.sign && abs >= 0.005 ? `+${body}` : body;
}

export function formatPct(value: number | null, opts: { sign?: boolean; digits?: number } = {}): string {
  if (value == null || !Number.isFinite(value)) return 'n/a';
  const pct = value * 100;
  const s = pct.toFixed(opts.digits ?? 1);
  return opts.sign && pct > 0 ? `+${s}%` : `${s}%`;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
