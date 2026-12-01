// Configuration: .env for a single company, plus an optional clients.json for agencies running the bot
// for several SaaS clients (each with its own Stripe key, Slack channel, currency and timezone).
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { parseFxRates, type FxRates } from './money.ts';
import { assertTimeZone } from './time.ts';

export type Env = Record<string, string | undefined>;

export interface ClientConfig {
  /** null for the single-company setup from .env */
  name: string | null;
  stripeKey: string | null;
  stripeApiVersion: string | null;
  slackWebhooks: string[];
  currency: string;
  timezone: string;
  fxRates: FxRates;
  history: 'subscriptions' | 'invoices';
  countPastDue: boolean;
  grossMargin: number;
  trendMonths: number;
  /** Slack team / channel ids whose /mrr slash command maps to this client. */
  slackTeamIds: string[];
  slackChannelIds: string[];
  schedules: Schedules;
}

export interface Schedules {
  monthly: string | null;
  weekly: string | null;
  daily: string | null;
}

export interface AppConfig {
  dataDir: string;
  port: number;
  apiToken: string | null;
  slackSigningSecrets: string[];
  aiInsights: 'auto' | 'off';
  cacheTtlMs: number;
  clients: ClientConfig[];
  clientsFile: string | null;
}

const bool = (v: string | undefined, dflt: boolean) => (v == null || v === '' ? dflt : /^(1|true|yes|on)$/i.test(v));
const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/** Loads ./.env (or the file in SAASMETRICS_ENV_FILE) into process.env without overriding real env vars. */
export function loadDotEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.SAASMETRICS_SKIP_DOTENV === '1') return null;
  const file = env.SAASMETRICS_ENV_FILE ?? path.resolve('.env');
  if (!existsSync(file)) return null;
  process.loadEnvFile(file);
  return file;
}

/** "env:NAME" -> process env value (keeps secrets out of clients.json). */
function resolveRef(v: unknown, env: Env, field: string, client: string): string | null {
  if (v == null || v === '') return null;
  if (typeof v !== 'string') throw new Error(`clients.json: "${field}" of ${client} must be a string`);
  if (v.startsWith('env:')) {
    const val = env[v.slice(4)];
    if (!val) throw new Error(`clients.json: ${client}.${field} points to env ${v.slice(4)}, which is not set`);
    return val;
  }
  return v;
}

const ClientFileSchema = z.array(
  z.looseObject({
    name: z.string().min(1),
    stripeKey: z.string().optional(),
    stripeApiVersion: z.string().optional(),
    slackWebhook: z.union([z.string(), z.array(z.string())]).optional(),
    currency: z.string().length(3).optional(),
    timezone: z.string().optional(),
    fxRates: z.string().optional(),
    history: z.enum(['subscriptions', 'invoices']).optional(),
    countPastDue: z.boolean().optional(),
    grossMargin: z.number().gt(0).lte(1).optional(),
    trendMonths: z.number().int().min(2).max(36).optional(),
    slackTeamIds: z.array(z.string()).optional(),
    slackChannelIds: z.array(z.string()).optional(),
    schedules: z.looseObject({ monthly: z.string().nullable().optional(), weekly: z.string().nullable().optional(), daily: z.string().nullable().optional() }).optional(),
    enabled: z.boolean().optional(),
  }),
);

function cronOrNull(v: string | undefined, dflt: string | null): string | null {
  if (v == null) return dflt;
  const s = v.trim();
  return s === '' || s === 'off' ? null : s;
}

export function loadConfig(env: Env = process.env): AppConfig {
  const currency = (env.REPORT_CURRENCY ?? 'usd').toLowerCase();
  if (!/^[a-z]{3}$/.test(currency)) throw new Error(`REPORT_CURRENCY "${currency}" is not a 3-letter currency code`);
  const history = (env.HISTORY_SOURCE ?? 'subscriptions').toLowerCase();
  if (history !== 'subscriptions' && history !== 'invoices') throw new Error('HISTORY_SOURCE must be "subscriptions" or "invoices"');
  const grossMargin = Number(env.GROSS_MARGIN ?? '1');
  if (!(grossMargin > 0 && grossMargin <= 1)) throw new Error('GROSS_MARGIN must be between 0 and 1 (e.g. 0.8)');
  const trendMonths = Number(env.TREND_MONTHS ?? '12');
  if (!Number.isInteger(trendMonths) || trendMonths < 2 || trendMonths > 36) throw new Error('TREND_MONTHS must be 2-36');

  const base: ClientConfig = {
    name: null,
    stripeKey: env.STRIPE_SECRET_KEY || null,
    stripeApiVersion: env.STRIPE_API_VERSION || null,
    slackWebhooks: list(env.SLACK_WEBHOOK_URL),
    currency,
    timezone: assertTimeZone(env.REPORT_TZ || 'UTC'),
    fxRates: parseFxRates(env.FX_RATES),
    history,
    countPastDue: bool(env.COUNT_PAST_DUE, true),
    grossMargin,
    trendMonths,
    slackTeamIds: [],
    slackChannelIds: [],
    schedules: {
      monthly: cronOrNull(env.MONTHLY_CRON, '0 9 1 * *'),
      weekly: cronOrNull(env.WEEKLY_CRON, '0 9 * * 1'),
      daily: cronOrNull(env.DAILY_CRON, null),
    },
  };

  const clientsFile = path.resolve(env.CLIENTS_FILE ?? 'clients.json');
  let clients: ClientConfig[] = [base];
  let usedFile: string | null = null;
  if (existsSync(clientsFile)) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(clientsFile, 'utf8'));
    } catch (err) {
      throw new Error(`${clientsFile} is not valid JSON: ${(err as Error).message}`);
    }
    const parsed = ClientFileSchema.safeParse(raw);
    if (!parsed.success) throw new Error(`${clientsFile}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    usedFile = clientsFile;
    clients = parsed.data
      .filter((c) => c.enabled !== false)
      .map((c) => {
        const webhooks = Array.isArray(c.slackWebhook) ? c.slackWebhook : c.slackWebhook ? [c.slackWebhook] : [];
        return {
          name: c.name,
          stripeKey: resolveRef(c.stripeKey, env, 'stripeKey', c.name),
          stripeApiVersion: c.stripeApiVersion ?? base.stripeApiVersion,
          slackWebhooks: webhooks.map((w, i) => resolveRef(w, env, `slackWebhook[${i}]`, c.name)!).filter(Boolean),
          currency: (c.currency ?? base.currency).toLowerCase(),
          timezone: assertTimeZone(c.timezone ?? base.timezone),
          fxRates: c.fxRates ? parseFxRates(c.fxRates) : base.fxRates,
          history: c.history ?? base.history,
          countPastDue: c.countPastDue ?? base.countPastDue,
          grossMargin: c.grossMargin ?? base.grossMargin,
          trendMonths: c.trendMonths ?? base.trendMonths,
          slackTeamIds: c.slackTeamIds ?? [],
          slackChannelIds: c.slackChannelIds ?? [],
          schedules: {
            monthly: c.schedules?.monthly === undefined ? base.schedules.monthly : c.schedules.monthly,
            weekly: c.schedules?.weekly === undefined ? base.schedules.weekly : c.schedules.weekly,
            daily: c.schedules?.daily === undefined ? base.schedules.daily : c.schedules.daily,
          },
        };
      });
    const names = new Set<string>();
    for (const c of clients) {
      const k = c.name!.toLowerCase();
      if (names.has(k)) throw new Error(`${clientsFile}: duplicate client name "${c.name}"`);
      names.add(k);
    }
  }

  const port = Number(env.PORT ?? '8787');
  return {
    dataDir: path.resolve(env.DATA_DIR ?? 'data'),
    port: Number.isInteger(port) ? port : 8787,
    apiToken: env.API_TOKEN || null,
    slackSigningSecrets: list(env.SLACK_SIGNING_SECRET),
    aiInsights: (env.AI_INSIGHTS ?? 'auto').toLowerCase() === 'off' ? 'off' : 'auto',
    cacheTtlMs: Number(env.CACHE_TTL_SECONDS ?? '600') * 1000,
    clients,
    clientsFile: usedFile,
  };
}

export function findClient(cfg: AppConfig, name: string | undefined | null): ClientConfig {
  if (!name) {
    if (cfg.clients.length === 1) return cfg.clients[0]!;
    throw new Error(`Several clients configured (${cfg.clients.map((c) => c.name).join(', ')}): pass --client <name> or --all`);
  }
  const c = cfg.clients.find((x) => x.name?.toLowerCase() === name.toLowerCase());
  if (!c) throw new Error(`Unknown client "${name}". Configured: ${cfg.clients.map((x) => x.name ?? '(default)').join(', ')}`);
  return c;
}
