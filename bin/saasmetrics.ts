#!/usr/bin/env node
// saasmetrics — SaaS key metrics (MRR, ARR, churn, ARPU, NRR) from Stripe, reported to Slack.
import { writeFileSync } from 'node:fs';
import { Command, Option } from 'commander';
import { createApp, KIND_PERIOD, type App } from '../src/app.ts';
import { findClient, loadConfig, loadDotEnv, type AppConfig, type ClientConfig } from '../src/config.ts';
import { customersCsv, trendCsv } from '../src/format/csv.ts';
import { formatMarkdown } from '../src/format/markdown.ts';
import { formatSlack } from '../src/format/slack.ts';
import { formatText } from '../src/format/text.ts';
import type { Report } from '../src/report.ts';
import { describeSchedules, startScheduler } from '../src/scheduler.ts';
import { createServer } from '../src/server.ts';
import { postToSlack, redactWebhook } from '../src/slack.ts';
import { generateDemoBundle } from '../src/sources/demo.ts';
import { fetchStripeBundle } from '../src/sources/stripe.ts';
import { createStripeClient, redactKey } from '../src/stripe/client.ts';
import { formatMoney } from '../src/money.ts';

// node:sqlite still prints an ExperimentalWarning on some Node 24 builds; it is stable enough for this use.
const emit = process.emitWarning.bind(process);
process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
  if (String(typeof w === 'string' ? w : w.message).includes('SQLite')) return;
  return (emit as (...a: unknown[]) => void)(w, ...rest);
}) as typeof process.emitWarning;

loadDotEnv();

const FORMATS = ['text', 'json', 'md', 'slack', 'customers-csv', 'trend-csv'] as const;
type Format = (typeof FORMATS)[number];

function getConfig(): AppConfig {
  return loadConfig(process.env);
}

function render(r: Report, format: Format, full = false): string {
  switch (format) {
    case 'json': {
      const { rows, ...rest } = r;
      return JSON.stringify(full ? r : rest, null, 2);
    }
    case 'md':
      return formatMarkdown(r);
    case 'slack':
      return JSON.stringify(formatSlack(r), null, 2);
    case 'customers-csv':
      return customersCsv(r);
    case 'trend-csv':
      return trendCsv(r);
    default:
      return formatText(r, { color: process.stdout.isTTY && !process.env.NO_COLOR });
  }
}

function targets(cfg: AppConfig, opts: { client?: string; all?: boolean }): ClientConfig[] {
  return opts.all ? cfg.clients : [findClient(cfg, opts.client)];
}

interface ReportOpts {
  period: string;
  client?: string;
  all?: boolean;
  source: string;
  history?: 'subscriptions' | 'invoices';
  format: Format;
  out?: string;
  send?: boolean;
  webhook?: string;
  ai: boolean;
  full?: boolean;
}

async function runReports(app: App, clients: ClientConfig[], o: ReportOpts): Promise<number> {
  let failures = 0;
  const outputs: string[] = [];
  for (const client of clients) {
    try {
      const report = await app.buildClientReport(client, { period: o.period, source: o.source, history: o.history, ai: o.ai });
      outputs.push(render(report, o.format, o.full));
      if (o.send || o.webhook) {
        const out = await app.sendReport(client, report, 'manual', { webhooks: o.webhook ? [o.webhook] : undefined });
        const who = client.name ?? 'Slack';
        if (out.status === 'sent') console.error(`✓ Sent ${report.period.label} to ${who} (${out.delivery!.delivered} webhook${out.delivery!.delivered === 1 ? '' : 's'})`);
        else {
          failures++;
          console.error(`✗ ${who}: ${out.status} — ${out.reason}`);
        }
      }
    } catch (err) {
      failures++;
      console.error(`✗ ${client.name ?? 'report'}: ${redactKey((err as Error).message)}`);
    }
  }
  const text = outputs.join(o.format === 'text' || o.format === 'md' ? '\n\n' : '\n');
  if (o.out) {
    writeFileSync(o.out, text);
    console.error(`Wrote ${o.out}`);
  } else if (text) console.log(text);
  return failures;
}

const program = new Command();
program
  .name('saasmetrics')
  .description('SaaS key metrics reporting bot: MRR, ARR, churn, ARPU, NRR and MRR movements from Stripe, posted to Slack.')
  .version('1.0.0');

const periodOpt = () => new Option('-p, --period <spec>', 'month (last complete) | YYYY-MM | mtd | week | yesterday | YYYY-MM-DD..YYYY-MM-DD').default('month');
const formatOpt = () => new Option('-f, --format <format>', 'output format').choices(FORMATS as unknown as string[]).default('text');
const historyOpt = () => new Option('--history <source>', 'subscriptions (fast) or invoices (exact upgrade/downgrade history)').choices(['subscriptions', 'invoices']);

program
  .command('report')
  .description('Calculate metrics for a period and print them (optionally post to Slack)')
  .addOption(periodOpt())
  .option('-c, --client <name>', 'client from clients.json')
  .option('--all', 'every client in clients.json')
  .option('-s, --source <source>', 'auto | stripe | demo | file:<bundle.json>', 'auto')
  .addOption(historyOpt())
  .addOption(formatOpt())
  .option('-o, --out <file>', 'write output to a file')
  .option('--send', 'post the report to the Slack webhook(s)')
  .option('--webhook <url>', 'post to this Slack webhook instead of the configured one')
  .option('--no-ai', 'rule-based summary only (no LLM call)')
  .option('--full', 'json: include every customer row')
  .action(async (o: ReportOpts) => {
    const app = createApp({ config: getConfig() });
    const failures = await runReports(app, targets(app.config, o), o);
    app.close();
    process.exitCode = failures ? 1 : 0;
  });

program
  .command('demo')
  .description('Full report on realistic demo data (no keys needed); --send posts it to Slack')
  .addOption(periodOpt())
  .addOption(formatOpt())
  .addOption(historyOpt())
  .option('-o, --out <file>', 'write output to a file')
  .option('--send', 'post the demo report to SLACK_WEBHOOK_URL')
  .option('--webhook <url>', 'post to this Slack webhook')
  .option('--ai', 'use the AI summary (needs an AI key); default is the rule-based summary', false)
  .action(async (o: ReportOpts) => {
    const cfg = getConfig();
    const base = cfg.clients[0]!;
    const demoClient: ClientConfig = { ...base, name: base.name ? 'Demo SaaS' : null };
    const app = createApp({ config: { ...cfg, clients: [demoClient] } });
    const failures = await runReports(app, [demoClient], { ...o, source: 'demo' });
    app.close();
    process.exitCode = failures ? 1 : 0;
  });

program
  .command('export')
  .description('Save the raw Stripe data used for reports to a JSON bundle (replay offline with --source file:<bundle>)')
  .option('-c, --client <name>', 'client from clients.json')
  .addOption(historyOpt())
  .option('--demo', 'export the demo data instead of Stripe')
  .requiredOption('-o, --out <file>', 'output file')
  .action(async (o: { client?: string; history?: 'subscriptions' | 'invoices'; demo?: boolean; out: string }) => {
    const cfg = getConfig();
    let bundle;
    if (o.demo) bundle = generateDemoBundle();
    else {
      const client = findClient(cfg, o.client);
      if (!client.stripeKey) throw new Error('No STRIPE_SECRET_KEY configured');
      bundle = await fetchStripeBundle(createStripeClient({ apiKey: client.stripeKey, apiVersion: client.stripeApiVersion ?? undefined }), {
        history: o.history ?? client.history,
        onProgress: (m) => process.stderr.write(`\r  ${m}      `),
      });
      process.stderr.write('\n');
    }
    writeFileSync(o.out, JSON.stringify(bundle));
    console.error(`Wrote ${o.out}: ${bundle.subscriptions.length} subscriptions${bundle.invoices ? `, ${bundle.invoices.length} invoices` : ''}`);
  });

program
  .command('serve')
  .description('Run the HTTP server (API + Slack /mrr command) and the report scheduler')
  .option('--port <port>', 'port (default PORT or 8787)')
  .option('--no-schedule', 'do not start the scheduler')
  .action(async (o: { port?: string; schedule: boolean }) => {
    const cfg = getConfig();
    const app = createApp({ config: cfg });
    const port = o.port ? Number(o.port) : cfg.port;
    const http = createServer(app).listen(port, () => {
      console.error(`saasmetrics listening on :${port}  (GET /health, GET /api/report, POST /api/report/send, POST /slack/commands)`);
      if (!cfg.apiToken) console.error('  /api routes are disabled until API_TOKEN is set');
      if (!cfg.slackSigningSecrets.length) console.error('  /slack/commands rejects requests until SLACK_SIGNING_SECRET is set');
    });
    const sched = o.schedule ? startScheduler(app) : null;
    for (const j of sched?.jobs ?? []) console.error(`  schedule ${j.client} ${j.kind.padEnd(7)} "${j.cron}" ${j.timezone} -> next ${j.next?.toISOString() ?? 'never'}`);
    const shutdown = () => {
      sched?.stop();
      http.close(() => {
        app.close();
        process.exit(0);
      });
      setTimeout(() => process.exit(0), 5000).unref();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });

program
  .command('run-scheduled <kind>')
  .description('Send a scheduled report now (monthly | weekly | daily); for system cron / GitHub Actions. Skips periods already sent.')
  .option('-c, --client <name>', 'client from clients.json')
  .option('--all', 'every client')
  .option('--force', 'send even if this period was already sent')
  .action(async (kind: string, o: { client?: string; all?: boolean; force?: boolean }) => {
    if (!(kind in KIND_PERIOD)) throw new Error('kind must be monthly, weekly or daily');
    const cfg = getConfig();
    const app = createApp({ config: cfg });
    const clients = o.all || (!o.client && cfg.clients.length > 1) ? cfg.clients : [findClient(cfg, o.client)];
    let failed = 0;
    for (const c of clients) {
      const out = await app.runScheduled(c, kind as keyof typeof KIND_PERIOD, { force: o.force });
      if (out.status === 'failed' || out.status === 'no-webhook') failed++;
    }
    app.close();
    process.exitCode = failed ? 1 : 0;
  });

program
  .command('schedules')
  .description('Show the configured report schedules and their next run')
  .action(() => {
    const jobs = describeSchedules(getConfig().clients);
    if (!jobs.length) console.log('No schedules (set MONTHLY_CRON / WEEKLY_CRON / DAILY_CRON).');
    for (const j of jobs) console.log(`${j.client.padEnd(16)} ${j.kind.padEnd(8)} ${j.cron.padEnd(14)} ${j.timezone.padEnd(20)} next ${j.next?.toISOString() ?? 'never'}`);
  });

program
  .command('history')
  .description('Reports sent to Slack')
  .option('-c, --client <name>', 'filter by client')
  .option('-n, --limit <n>', 'rows', '30')
  .action((o: { client?: string; limit: string }) => {
    const app = createApp({ config: getConfig() });
    const rows = app.getStore().history(Number(o.limit), o.client);
    if (!rows.length) console.log('No reports sent yet.');
    for (const r of rows) {
      console.log(
        `${new Date(r.sent_at).toISOString().slice(0, 16).replace('T', ' ')}  ${r.client.padEnd(14)} ${r.kind.padEnd(8)} ${r.period_key.padEnd(18)} ${r.status.padEnd(8)} MRR ${formatMoney(r.mrr, 'usd').padStart(12)}  ${r.customers} customers`,
      );
    }
    app.close();
  });

program
  .command('test-slack')
  .description('Send a test message to the Slack webhook(s)')
  .option('-c, --client <name>', 'client from clients.json')
  .action(async (o: { client?: string }) => {
    const client = findClient(getConfig(), o.client);
    if (!client.slackWebhooks.length) throw new Error('SLACK_WEBHOOK_URL is not set');
    for (const url of client.slackWebhooks) {
      await postToSlack(url, { text: ':white_check_mark: saasmetrics is connected. Monthly SaaS metrics will be posted here.' });
      console.log(`✓ ${redactWebhook(url)}`);
    }
  });

program
  .command('doctor')
  .description('Check configuration, Stripe access, Slack and AI models')
  .option('--ping', 'also call each AI model once')
  .action(async (o: { ping?: boolean }) => {
    let problems = 0;
    const ok = (m: string) => console.log(`  ✓ ${m}`);
    const bad = (m: string) => {
      problems++;
      console.log(`  ✗ ${m}`);
    };
    let cfg: AppConfig;
    try {
      cfg = getConfig();
      ok(`config loaded${cfg.clientsFile ? ` (${cfg.clients.length} clients from ${cfg.clientsFile})` : ''}`);
    } catch (err) {
      bad((err as Error).message);
      process.exitCode = 1;
      return;
    }
    for (const c of cfg.clients) {
      console.log(`\n${c.name ?? 'Company'} — ${c.currency.toUpperCase()}, ${c.timezone}, history from ${c.history}`);
      if (!c.stripeKey) bad('STRIPE_SECRET_KEY missing (reports only work with --source demo)');
      else {
        try {
          const stripe = createStripeClient({ apiKey: c.stripeKey, apiVersion: c.stripeApiVersion ?? undefined, maxRetries: 1 });
          const page = await stripe.get<{ data: unknown[]; has_more: boolean }>('/v1/subscriptions', { status: 'all', limit: 3 });
          ok(`Stripe ${stripe.livemode ? 'LIVE' : 'test'} key works (${page.data.length}${page.has_more ? '+' : ''} subscriptions visible)`);
          if (c.history === 'invoices') {
            await stripe.get('/v1/invoices', { limit: 1 });
            ok('invoice read access');
          }
          await stripe.get('/v1/products', { limit: 1 });
          ok('product read access');
        } catch (err) {
          bad(`Stripe: ${redactKey((err as Error).message)} — a restricted key needs read access to Subscriptions, Customers, Products, Prices, Coupons${c.history === 'invoices' ? ', Invoices' : ''}`);
        }
      }
      if (!c.slackWebhooks.length) bad('SLACK_WEBHOOK_URL missing (reports print to the console only)');
      else for (const w of c.slackWebhooks) (/^https:\/\/hooks\.slack\.com\//.test(w) ? ok : bad)(`Slack webhook ${redactWebhook(w)}`);
      const sched = describeSchedules([c]);
      for (const j of sched) ok(`${j.kind} report "${j.cron}" next ${j.next?.toISOString()}`);
    }
    console.log('\nServer');
    (cfg.apiToken ? ok : bad)(cfg.apiToken ? 'API_TOKEN set' : 'API_TOKEN not set (/api routes disabled)');
    (cfg.slackSigningSecrets.length ? ok : bad)(cfg.slackSigningSecrets.length ? 'SLACK_SIGNING_SECRET set (/mrr slash command)' : 'SLACK_SIGNING_SECRET not set (/mrr slash command disabled)');

    console.log('\nAI summary');
    const app = createApp({ config: cfg });
    const ai = app.getAi();
    if (!ai) console.log(`  - ${cfg.aiInsights === 'off' ? 'AI_INSIGHTS=off' : 'no AI key set'}: rule-based summaries are used (fully functional)`);
    else {
      for (const s of ai.status()) {
        if (!s.enabled) continue;
        if (o.ping) {
          try {
            const r = await ai.generate({ only: s.id, messages: [{ role: 'user', content: 'Reply with the word OK.' }], maxTokens: 1024, totalBudgetMs: 20_000 });
            ok(`${s.id} ${r.ms} ms`);
          } catch (err) {
            bad(`${s.id}: ${(err as Error).message.slice(0, 120)}`);
          }
        } else ok(`${s.id} configured`);
      }
    }
    app.close();
    console.log(problems ? `\n${problems} problem(s) found.` : '\nAll good.');
    process.exitCode = problems ? 1 : 0;
  });

program.parseAsync().catch((err: Error) => {
  console.error(`Error: ${redactKey(err.message)}`);
  process.exitCode = 1;
});
