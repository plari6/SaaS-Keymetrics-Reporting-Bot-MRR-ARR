// Cron schedules per client in the client's timezone, with catch-up after downtime and retries.
import { Cron } from 'croner';
import { clientKey, KIND_PERIOD, type App } from './app.ts';
import type { ClientConfig } from './config.ts';
import { resolvePeriod } from './time.ts';

type Kind = keyof typeof KIND_PERIOD;
const KINDS: Kind[] = ['monthly', 'weekly', 'daily'];

export interface ScheduledJob {
  client: string;
  kind: Kind;
  cron: string;
  timezone: string;
  next: Date | null;
}

export function describeSchedules(clients: ClientConfig[]): ScheduledJob[] {
  const out: ScheduledJob[] = [];
  for (const c of clients) {
    for (const kind of KINDS) {
      const expr = c.schedules[kind];
      if (!expr) continue;
      const job = new Cron(expr, { timezone: c.timezone, paused: true });
      out.push({ client: c.name ?? 'default', kind, cron: expr, timezone: c.timezone, next: job.nextRun() });
      job.stop();
    }
  }
  return out;
}

export function startScheduler(app: App, opts: { retryDelaysMs?: number[]; catchUp?: boolean } = {}): { stop: () => void; jobs: ScheduledJob[] } {
  const retryDelays = opts.retryDelaysMs ?? [5 * 60_000, 15 * 60_000, 60 * 60_000];
  const crons: Cron[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const run = async (client: ClientConfig, kind: Kind, attempt = 0, asOf?: number) => {
    const out = await app.runScheduled(client, kind, { asOf });
    if (out.status === 'failed' && attempt < retryDelays.length) {
      const t = setTimeout(() => {
        timers.delete(t);
        void run(client, kind, attempt + 1, asOf);
      }, retryDelays[attempt]);
      timers.add(t);
      app.log(`[schedule] retrying ${client.name ?? 'default'} ${kind} in ${Math.round(retryDelays[attempt]! / 60_000)} min`);
    }
  };

  for (const client of app.config.clients) {
    for (const kind of KINDS) {
      const expr = client.schedules[kind];
      if (!expr) continue;
      if (!client.slackWebhooks.length) {
        app.log(`[schedule] ${client.name ?? 'default'} ${kind}: no Slack webhook, not scheduled`);
        continue;
      }
      const job = new Cron(expr, { timezone: client.timezone, protect: true, catch: (e) => app.log(`[schedule] ${String(e)}`) }, () => run(client, kind));
      crons.push(job);

      // Catch-up: the bot was down at the last fire time and that period was never sent.
      if (opts.catchUp !== false) {
        const last = job.previousRuns(1, new Date(app.now()))[0];
        if (last) {
          const period = resolvePeriod(KIND_PERIOD[kind], last.getTime(), client.timezone);
          const rows = app.getStore().history(500, clientKey(client)).filter((r) => r.kind === kind);
          const ranBefore = rows.length > 0; // never surprise a fresh install with an old report
          if (ranBefore && !rows.some((r) => r.period_key === period.key && r.status === 'sent')) {
            app.log(`[schedule] catching up missed ${kind} report ${period.key} for ${client.name ?? 'default'}`);
            void run(client, kind, 0, kind === 'daily' ? undefined : last.getTime() + 1000);
          }
        }
      }
    }
  }
  return {
    jobs: describeSchedules(app.config.clients),
    stop: () => {
      crons.forEach((c) => c.stop());
      timers.forEach((t) => clearTimeout(t));
    },
  };
}
