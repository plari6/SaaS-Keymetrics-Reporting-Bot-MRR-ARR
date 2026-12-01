// Orchestration shared by the CLI, the HTTP server and the scheduler:
// load data (Stripe / file / demo) -> build report -> insights -> deliver to Slack (exactly once).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRouterFromEnv, type LLMRouter } from './ai/index.js';
import type { AppConfig, ClientConfig } from './config.ts';
import type { Dataset } from './dataset.ts';
import { formatSlack } from './format/slack.ts';
import { generateInsights } from './insights.ts';
import { FxConverter } from './money.ts';
import { buildReport, type Report } from './report.ts';
import { broadcast, type DeliveryResult } from './slack.ts';
import { generateDemoBundle } from './sources/demo.ts';
import { buildDataset, fetchStripeBundle, type StripeBundle } from './sources/stripe.ts';
import { Store } from './store.ts';
import { createStripeClient } from './stripe/client.ts';
import { resolvePeriod, type Period } from './time.ts';

export type SourceSpec = string; // 'auto' | 'stripe' | 'demo' | 'file:<path>' | '<path>.json'
export type ReportKind = 'monthly' | 'weekly' | 'daily' | 'manual';

export const KIND_PERIOD: Record<Exclude<ReportKind, 'manual'>, string> = { monthly: 'month', weekly: 'week', daily: 'mtd' };

export interface AppDeps {
  config: AppConfig;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** undefined = build from env when AI_INSIGHTS=auto; null = no AI. */
  ai?: LLMRouter | null;
  store?: Store;
  log?: (msg: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface ReportRequest {
  period?: string;
  source?: SourceSpec;
  history?: 'subscriptions' | 'invoices';
  ai?: boolean;
  refresh?: boolean;
  /** Evaluate as if "now" were this instant (scheduler catch-up). */
  asOf?: number;
}

export interface SendOutcome {
  status: 'sent' | 'skipped' | 'failed' | 'no-webhook';
  reason?: string;
  delivery?: DeliveryResult;
}

export function clientKey(c: ClientConfig): string {
  return c.name ?? 'default';
}

export function createApp(deps: AppDeps) {
  const { config } = deps;
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((m: string) => console.error(m));
  let store = deps.store ?? null;
  let ai: LLMRouter | null | undefined = deps.ai;
  const cache = new Map<string, { at: number; ds: Dataset }>();

  const getStore = () => (store ??= new Store(path.join(config.dataDir, 'saasmetrics.db')));
  const getAi = (): LLMRouter | null => {
    if (ai !== undefined) return ai;
    if (config.aiInsights === 'off') return (ai = null);
    const r = createRouterFromEnv(process.env, {
      fetchImpl: deps.fetchImpl,
      onEvent: (e) => {
        if (e.type === 'failure') log(`[ai] ${e.target} ${e.kind} -> next model`);
      },
    });
    return (ai = r.enabledCount > 0 ? r : null);
  };

  function resolveSource(client: ClientConfig, spec: SourceSpec = 'auto'): SourceSpec {
    if (spec !== 'auto') return spec;
    if (client.stripeKey) return 'stripe';
    throw Object.assign(
      new Error(`No Stripe key for ${client.name ?? 'this company'}: set STRIPE_SECRET_KEY (a restricted key with read access is enough), or try --source demo`),
      { status: 503 },
    );
  }

  async function loadBundle(client: ClientConfig, source: SourceSpec, history: 'subscriptions' | 'invoices', at: number): Promise<{ bundle: StripeBundle; label: string; demo: boolean }> {
    if (source === 'demo') return { bundle: generateDemoBundle({ now: at }), label: 'demo data', demo: true };
    if (source === 'stripe') {
      if (!client.stripeKey) throw new Error(`No Stripe key configured for ${client.name ?? 'this company'}`);
      const stripe = createStripeClient({ apiKey: client.stripeKey, fetchImpl: deps.fetchImpl, apiVersion: client.stripeApiVersion ?? undefined, sleep: deps.sleep });
      const bundle = await fetchStripeBundle(stripe, { history, onProgress: (m) => log(`  stripe ${m}`) });
      return { bundle, label: `stripe:${history}`, demo: false };
    }
    const file = source.startsWith('file:') ? source.slice(5) : source;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`Cannot read source "${source}": ${(err as Error).message}. Use auto, stripe, demo or file:<bundle.json>`);
    }
    let bundle: StripeBundle;
    if (Array.isArray(raw)) bundle = { subscriptions: raw };
    else if (raw && typeof raw === 'object' && Array.isArray((raw as StripeBundle).subscriptions)) bundle = raw as StripeBundle;
    else if (raw && typeof raw === 'object' && Array.isArray((raw as { data?: unknown[] }).data)) bundle = { subscriptions: (raw as { data: unknown[] }).data };
    else throw new Error(`${file}: expected an export bundle, a Stripe list response ({ "data": [...] }) or an array of subscriptions`);
    return { bundle, label: `file:${path.basename(file)}`, demo: false };
  }

  async function loadDataset(client: ClientConfig, req: ReportRequest = {}): Promise<Dataset> {
    const source = resolveSource(client, req.source);
    const demo = source === 'demo';
    // The demo ships invoice history so plan upgrades and downgrades show up.
    const history = req.history ?? (demo ? 'invoices' : client.history);
    const at = req.asOf ?? now();
    const key = `${clientKey(client)}|${source}|${history}`;
    const hit = cache.get(key);
    if (!req.refresh && req.asOf == null && hit && at - hit.at < config.cacheTtlMs) return hit.ds;

    const { bundle, label } = await loadBundle(client, source, history, at);
    const currency = demo ? 'usd' : client.currency;
    const fxRates = demo ? { eur: 1.08, ...client.fxRates } : client.fxRates;
    const ds = buildDataset(bundle, {
      currency,
      fx: new FxConverter(currency, fxRates),
      now: at,
      countPastDue: client.countPastDue,
      history,
      source: label === 'demo data' ? `demo data (${history})` : label,
    });
    if (req.asOf == null) cache.set(key, { at, ds });
    return ds;
  }

  async function buildClientReport(client: ClientConfig, req: ReportRequest = {}): Promise<Report> {
    const at = req.asOf ?? now();
    const ds = await loadDataset(client, req);
    const period: Period = resolvePeriod(req.period ?? 'month', at, client.timezone);
    const report = buildReport(ds, period, {
      now: at,
      trendMonths: client.trendMonths,
      grossMargin: client.grossMargin,
      client: client.name,
    });
    report.insights = await generateInsights(report, req.ai === false ? null : getAi(), log);
    return report;
  }

  /**
   * Post a report to the client's Slack webhook(s). Scheduled kinds are claimed in SQLite first, so a
   * period is posted exactly once even across restarts; `force` re-sends.
   */
  async function sendReport(client: ClientConfig, report: Report, kind: ReportKind, opts: { force?: boolean; webhooks?: string[] } = {}): Promise<SendOutcome> {
    const webhooks = opts.webhooks ?? client.slackWebhooks;
    if (!webhooks.length) return { status: 'no-webhook', reason: `SLACK_WEBHOOK_URL is not set for ${client.name ?? 'this company'}` };
    const db = getStore();
    const ck = clientKey(client);
    const pk = report.period.key;
    if (kind !== 'manual') {
      if (opts.force) db.release(ck, pk, kind);
      if (!db.claim(ck, pk, kind, now())) return { status: 'skipped', reason: `${kind} report for ${pk} was already sent` };
    }
    const delivery = await broadcast(webhooks, formatSlack(report), { fetchImpl: deps.fetchImpl, sleep: deps.sleep });
    if (delivery.delivered > 0) {
      db.finish(ck, pk, kind, 'sent', report, delivery.failed.length ? JSON.stringify(delivery.failed) : null, now());
      for (const f of delivery.failed) log(`  slack delivery failed: ${f.error}`);
      return { status: 'sent', delivery };
    }
    db.finish(ck, pk, kind, 'failed', report, JSON.stringify(delivery.failed), now());
    return { status: 'failed', reason: delivery.failed.map((f) => f.error).join('; '), delivery };
  }

  /** Build + send one scheduled report kind for one client. Never throws. */
  async function runScheduled(client: ClientConfig, kind: Exclude<ReportKind, 'manual'>, opts: { asOf?: number; force?: boolean } = {}): Promise<SendOutcome> {
    const label = `${client.name ?? 'default'} ${kind}`;
    try {
      const period = resolvePeriod(KIND_PERIOD[kind], opts.asOf ?? now(), client.timezone);
      // Cheap pre-check before calling Stripe.
      const prior = getStore().history(200, clientKey(client)).find((r) => r.period_key === period.key && r.kind === kind);
      if (!opts.force && prior?.status === 'sent') return { status: 'skipped', reason: `${kind} report for ${period.key} was already sent` };
      const report = await buildClientReport(client, { period: KIND_PERIOD[kind], asOf: opts.asOf, refresh: true });
      const out = await sendReport(client, report, kind, { force: opts.force });
      log(`[schedule] ${label} ${period.key}: ${out.status}${out.reason ? ` (${out.reason})` : ''}`);
      return out;
    } catch (err) {
      log(`[schedule] ${label} failed: ${(err as Error).message}`);
      return { status: 'failed', reason: (err as Error).message };
    }
  }

  return {
    config,
    loadDataset,
    buildClientReport,
    sendReport,
    runScheduled,
    getStore,
    getAi,
    now,
    log,
    close: () => store?.close(),
  };
}

export type App = ReturnType<typeof createApp>;
