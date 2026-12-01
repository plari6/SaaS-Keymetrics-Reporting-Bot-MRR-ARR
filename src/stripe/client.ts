// Minimal Stripe REST client over fetch: auth, pagination, retries with backoff, timeouts.
// No Stripe SDK: we only read lists, and this keeps the dependency count at zero.

export class StripeApiError extends Error {
  status: number;
  code: string | undefined;
  type: string | undefined;
  constructor(message: string, status: number, code?: string, type?: string) {
    super(message);
    this.name = 'StripeApiError';
    this.status = status;
    this.code = code;
    this.type = type;
  }
}

export interface StripeClientOptions {
  apiKey: string;
  baseURL?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Pin an API version (Stripe-Version header). Default: the account's version. */
  apiVersion?: string;
}

export type Params = Record<string, string | number | boolean | string[] | undefined>;

export interface StripeClient {
  get<T = unknown>(path: string, params?: Params): Promise<T>;
  /** Iterate every object of a list endpoint (auto-pagination). */
  listAll<T = unknown>(path: string, params?: Params, opts?: { max?: number; onPage?: (count: number) => void }): Promise<T[]>;
  readonly livemode: boolean | null;
}

function encode(params: Params = {}): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const item of v) q.append(`${k}[]`, item);
    else q.append(k, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}

export function redactKey(text: string): string {
  return text.replace(/\b(sk|rk)_(live|test)_[A-Za-z0-9]+/g, '$1_$2_***');
}

export function createStripeClient(opts: StripeClientOptions): StripeClient {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base = (opts.baseURL ?? 'https://api.stripe.com').replace(/\/$/, '');
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const maxRetries = opts.maxRetries ?? 4;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  if (!/^(sk|rk)_(live|test)_/.test(opts.apiKey)) {
    throw new Error('STRIPE_SECRET_KEY must be a secret (sk_...) or restricted (rk_...) key');
  }
  const livemode = opts.apiKey.includes('_live_');

  async function get<T>(path: string, params?: Params): Promise<T> {
    const url = `${base}${path}${encode(params)}`;
    let lastErr: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let res: Response;
      try {
        const headers: Record<string, string> = { Authorization: `Bearer ${opts.apiKey}` };
        if (opts.apiVersion) headers['Stripe-Version'] = opts.apiVersion;
        res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      } catch (err) {
        lastErr = new Error(`Stripe request failed (${path}): ${redactKey((err as Error).message)}`);
        if (attempt < maxRetries) {
          await sleep(500 * 2 ** attempt);
          continue;
        }
        throw lastErr;
      }
      if (res.ok) return (await res.json()) as T;

      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string; code?: string; type?: string } };
      const msg = redactKey(body.error?.message ?? `HTTP ${res.status}`);
      const err = new StripeApiError(`Stripe ${res.status} on ${path}: ${msg}`, res.status, body.error?.code, body.error?.type);
      // 429 (rate limit / lock timeout) and 5xx are safe to retry for GET requests.
      const retryable = res.status === 429 || res.status >= 500 || res.headers.get('stripe-should-retry') === 'true';
      if (!retryable || attempt === maxRetries) throw err;
      lastErr = err;
      const retryAfter = Number(res.headers.get('retry-after'));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : Math.min(8000, 500 * 2 ** attempt + Math.random() * 250));
    }
    throw lastErr;
  }

  async function listAll<T>(path: string, params: Params = {}, o: { max?: number; onPage?: (count: number) => void } = {}): Promise<T[]> {
    const out: T[] = [];
    let startingAfter: string | undefined;
    const max = o.max ?? Infinity;
    for (;;) {
      const page = await get<{ data: (T & { id: string })[]; has_more: boolean }>(path, {
        limit: 100,
        ...params,
        starting_after: startingAfter,
      });
      out.push(...page.data);
      o.onPage?.(out.length);
      if (!page.has_more || page.data.length === 0 || out.length >= max) break;
      startingAfter = page.data.at(-1)!.id;
    }
    return out.slice(0, max);
  }

  return { get, listAll, livemode };
}
