// Express 5 server: health, a token-protected JSON/Markdown API, and the Slack slash command (/mrr).
import { timingSafeEqual } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { App } from './app.ts';
import type { ClientConfig } from './config.ts';
import { customersCsv, trendCsv } from './format/csv.ts';
import { formatMarkdown } from './format/markdown.ts';
import { formatSlack } from './format/slack.ts';
import { formatText } from './format/text.ts';
import { postToSlack, verifySlackSignature } from './slack.ts';

const PERIOD_RE = /^(month|last-month|mtd|this-month|week|last-week|day|yesterday|today|\d{4}-\d{2}|\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2})$/i;

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface ServerOptions {
  fetchImpl?: typeof fetch;
  /** Wait for slash command follow-ups (tests). */
  onBackground?: (p: Promise<unknown>) => void;
}

export function createServer(app: App, opts: ServerOptions = {}) {
  const server = express();
  server.disable('x-powered-by');
  server.set('trust proxy', 1);
  const started = Date.now();

  server.get('/health', (_req, res) => {
    const ai = app.getAi();
    res.json({
      ok: true,
      uptimeSec: Math.round((Date.now() - started) / 1000),
      clients: app.config.clients.map((c) => ({ name: c.name ?? 'default', stripe: Boolean(c.stripeKey), slack: c.slackWebhooks.length })),
      ai: ai ? ai.status().map((s) => ({ id: s.id, state: s.state })) : 'off',
    });
  });

  // ---- token-protected API ----
  const auth = (req: Request, res: Response, next: NextFunction) => {
    const token = app.config.apiToken;
    if (!token) return void res.status(503).json({ error: 'API disabled: set API_TOKEN to enable /api routes' });
    const given = (req.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!given || !safeEqual(given, token)) return void res.status(401).json({ error: 'invalid or missing bearer token' });
    next();
  };

  const pickClient = (name: unknown): ClientConfig => {
    const clients = app.config.clients;
    if (typeof name === 'string' && name) {
      const c = clients.find((x) => (x.name ?? 'default').toLowerCase() === name.toLowerCase());
      if (!c) throw Object.assign(new Error(`unknown client "${name}"`), { status: 404 });
      return c;
    }
    if (clients.length === 1) return clients[0]!;
    throw Object.assign(new Error('several clients configured: pass ?client=<name>'), { status: 400 });
  };

  server.get('/api/report', auth, async (req, res) => {
    const client = pickClient(req.query.client);
    const period = typeof req.query.period === 'string' ? req.query.period : 'month';
    if (!PERIOD_RE.test(period)) return void res.status(400).json({ error: `bad period "${period}"` });
    const report = await app.buildClientReport(client, {
      period,
      source: typeof req.query.source === 'string' && req.query.source === 'demo' ? 'demo' : 'auto',
      ai: req.query.ai !== 'false',
      refresh: req.query.refresh === 'true',
    });
    const format = String(req.query.format ?? 'json');
    if (format === 'md' || format === 'markdown') return void res.type('text/markdown').send(formatMarkdown(report));
    if (format === 'text') return void res.type('text/plain').send(formatText(report));
    if (format === 'slack') return void res.json(formatSlack(report));
    if (format === 'customers.csv') return void res.type('text/csv').send(customersCsv(report));
    if (format === 'trend.csv') return void res.type('text/csv').send(trendCsv(report));
    const { rows, ...rest } = report;
    res.json(req.query.rows === 'true' ? report : rest);
  });

  server.post('/api/report/send', auth, express.json({ limit: '16kb' }), async (req, res) => {
    const body = (req.body ?? {}) as { client?: string; period?: string; kind?: string; force?: boolean };
    const client = pickClient(body.client);
    const period = body.period ?? 'month';
    if (!PERIOD_RE.test(period)) return void res.status(400).json({ error: `bad period "${period}"` });
    const report = await app.buildClientReport(client, { period, refresh: true });
    const out = await app.sendReport(client, report, 'manual', { force: body.force });
    res.status(out.status === 'failed' ? 502 : 200).json({ period: report.period.key, ...out });
  });

  // ---- Slack slash command: /mrr [client] [period] [public] ----
  server.post('/slack/commands', express.raw({ type: '*/*', limit: '64kb' }), (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    const check = verifySlackSignature(app.config.slackSigningSecrets, req.get('x-slack-request-timestamp'), req.get('x-slack-signature'), raw);
    if (!check.ok) return void res.status(401).send(check.reason);
    const form = new URLSearchParams(raw);
    if (form.get('ssl_check') === '1') return void res.send('');

    const words = (form.get('text') ?? '').trim().split(/\s+/).filter(Boolean);
    if (words[0]?.toLowerCase() === 'help') {
      return void res.json({
        response_type: 'ephemeral',
        text: 'Usage: `/mrr [client] [month|YYYY-MM|mtd|week|yesterday] [public]`\nExamples: `/mrr` (last month) · `/mrr mtd` · `/mrr 2026-10 public`',
      });
    }
    const isPublic = words.some((w) => /^(public|share|channel)$/i.test(w));
    const rest = words.filter((w) => !/^(public|share|channel)$/i.test(w));
    const period = rest.find((w) => PERIOD_RE.test(w)) ?? 'month';
    const named = rest.find((w) => !PERIOD_RE.test(w));

    // Which client? channel mapping -> team mapping -> name in the text -> the only client.
    const clients = app.config.clients;
    const channelId = form.get('channel_id') ?? '';
    const teamId = form.get('team_id') ?? '';
    let client: ClientConfig | undefined =
      clients.find((c) => c.slackChannelIds.includes(channelId)) ??
      (named ? clients.find((c) => (c.name ?? '').toLowerCase() === named.toLowerCase()) : undefined) ??
      clients.find((c) => c.slackTeamIds.includes(teamId));
    if (!client && clients.length === 1) client = clients[0];
    if (!client) {
      return void res.json({ response_type: 'ephemeral', text: `Which company? Try \`/mrr <client> ${period}\` with one of: ${clients.map((c) => c.name).join(', ')}` });
    }
    const responseUrl = form.get('response_url');
    if (!responseUrl || !/^https:\/\/hooks\.slack\.com\//.test(responseUrl)) return void res.status(400).send('missing response_url');

    // Stripe can take longer than Slack's 3-second limit: acknowledge now, answer via response_url.
    res.json({ response_type: 'ephemeral', text: `:hourglass_flowing_sand: Crunching ${client.name ? `${client.name} ` : ''}metrics for \`${period}\`…` });
    const job = (async () => {
      try {
        const report = await app.buildClientReport(client, { period });
        const msg = formatSlack(report);
        await postToSlack(responseUrl, { ...msg, response_type: isPublic ? 'in_channel' : 'ephemeral', replace_original: false }, { fetchImpl: opts.fetchImpl });
      } catch (err) {
        app.log(`[slash] ${(err as Error).message}`);
        await postToSlack(responseUrl, { response_type: 'ephemeral', text: `:x: Could not build the report: ${(err as Error).message}` }, { fetchImpl: opts.fetchImpl }).catch(() => {});
      }
    })();
    opts.onBackground?.(job);
  });

  // Express 5 forwards async errors here.
  server.use((err: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
    if (status >= 500) app.log(`[http] ${err.message}`);
    res.status(status).json({ error: err.message });
  });
  return server;
}
