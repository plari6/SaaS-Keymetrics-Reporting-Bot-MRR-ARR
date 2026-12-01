# SaaS Key Metrics Reporting Bot (MRR / ARR)

`saasmetrics` reads a SaaS company's Stripe account and posts a founder-ready metrics report to Slack: **MRR, ARR, churn rate, ARPU**, NRR/GRR, quick ratio, LTV, MRR movements (new, expansion, contraction, churn, reactivation), MRR at risk, the plan mix, a 12-month trend, top wins and losses, why customers left, and a plain-English summary with next actions.

It runs as a CLI, as an Express server with a Slack `/mrr` slash command, and on a schedule (monthly, weekly, or a daily month-to-date pulse). One install can report for many SaaS clients at once (agency mode).

**Stack:** TypeScript (Node 24, no build step). Stripe subscription payloads drive money math, so the code uses typed, zod-validated contracts. Express 5, commander, croner, `node:sqlite`. Stripe and Slack are called with plain `fetch`, with no SDKs.

```
Stripe (read-only key) ──► subscriptions / invoices ──► per-customer MRR segments ──► metrics engine
                                                                                        │
           Slack webhook(s) ◄── Block Kit report ◄── rules + AI summary (grounded) ◄────┤
           /mrr slash command ◄─────────────────────────────────────────────────────────┤
           JSON / Markdown / CSV API & CLI ◄────────────────────────────────────────────┘
```

## Quick start (no keys needed)

```bash
npm install
npm run demo                         # full report on a realistic demo SaaS (14 months of data)
node bin/saasmetrics.ts demo -p 2026-06 -f md      # any month, as Markdown
node bin/saasmetrics.ts demo --send --webhook https://hooks.slack.com/services/...   # see it in Slack
npm test                             # tsc + 38 tests, no network
```

## Connect a real company

1. **Stripe:** create a **restricted key** (Developers → API keys → Create restricted key) with **Read** access to Subscriptions, Customers, Products, Prices and Coupons (add Invoices if you use `HISTORY_SOURCE=invoices`). The bot never writes to Stripe.
2. **Slack:** create an app with an [incoming webhook](https://api.slack.com/messaging/webhooks) for the channel (for example `#metrics`).
3. `cp .env.example .env`, fill in `STRIPE_SECRET_KEY`, `SLACK_WEBHOOK_URL`, `REPORT_TZ` and `REPORT_CURRENCY`.
4. Check the setup and send a report:

```bash
node bin/saasmetrics.ts doctor             # key permissions, webhook, schedules, AI models
node bin/saasmetrics.ts report             # last complete month in the terminal
node bin/saasmetrics.ts report --send      # ...and post it to Slack
npm start                                  # server + scheduler (monthly report on the 1st, 09:00)
```

## Commands

| Command | What it does |
|---|---|
| `report [-p period] [-f format] [--send] [-c client \| --all]` | Calculate and print, optionally post to Slack. Periods: `month` (last complete), `YYYY-MM`, `mtd`, `week`, `yesterday`, `YYYY-MM-DD..YYYY-MM-DD`. Formats: `text`, `json`, `md`, `slack`, `customers-csv`, `trend-csv`. |
| `demo` | The same report on built-in demo data. |
| `serve` | HTTP server and scheduler. |
| `run-scheduled monthly\|weekly\|daily` | For system cron or GitHub Actions; skips periods already sent. |
| `export -o bundle.json [--history invoices]` | Saves the raw Stripe data. Replay it offline with `report --source file:bundle.json`. |
| `schedules`, `history`, `test-slack`, `doctor [--ping]` | Operations. |

## How the numbers are calculated

- **MRR per subscription:** price × quantity, normalized to a month (yearly ÷ 12, weekly × 52/12, `interval_count`). It handles graduated and volume tiers (tiers are fetched), legacy `plan` objects, zero-decimal currencies, and percent and amount coupons with their start and end dates. `once` coupons are ignored, which is the Baremetrics/ChartMogul standard. Metered items are flagged, not guessed.
- **What counts:** trials start counting at `trial_end`. `incomplete` never counts. `past_due` counts until Stripe cancels the subscription (`COUNT_PAST_DUE=false` changes this). `unpaid` and `paused` stop counting at the current period start. Canceled subscriptions stop at `ended_at`, and scheduled cancellations keep counting until they end, but are listed as *at risk*.
- **Movements:** for each customer, the engine walks every change point inside the period and classifies each step. A customer who signs up and upgrades in the same month counts as New + Expansion; one who joins and leaves in the same month counts as New + Churn. Nothing is netted away. Reactivation means the customer paid before. Opening + movements = closing for every month, and the tests check this.
- **Rates:** customer churn = customers active at the opening with no MRR at the close ÷ opening customers. Gross MRR churn = (churn + contraction) ÷ opening MRR. Net MRR churn subtracts expansion. NRR and GRR are measured on the opening cohort only. Quick ratio = (new + expansion + reactivation) ÷ (churn + contraction). LTV = ARPU × `GROSS_MARGIN` ÷ the average monthly customer churn of the last 3 complete months.
- **History source:** `subscriptions` (default, fast) uses each subscription's current price for its whole life, so past upgrades are invisible. `invoices` rebuilds history from paid and open recurring invoice lines (excluding prorations and voids, net of discounts, trimming overlap when an upgrade resets the billing anchor), so upgrades and downgrades land in the month they happened. Both modes agree on today's MRR.
- **Multi-currency:** everything is converted to `REPORT_CURRENCY` with `FX_RATES`. Subscriptions in a currency with no rate are excluded, with a warning in the report.
- **Periods:** month and week boundaries are computed in `REPORT_TZ` and are DST-safe.

## Slack

- **Scheduled reports** use Block Kit with a plain-text fallback. If Slack rejects the blocks, the bot resends the report as text. It retries 429 (honouring `Retry-After`) and 5xx responses, and fans out to several webhooks (for example founders plus investors). Each period is posted **exactly once**: sends are claimed in SQLite, so restarts and two running instances are safe. After downtime, a missed report is caught up (never on a fresh install). Failed sends are retried after 5, 15 and 60 minutes.
- **Slash command:** create a `/mrr` command pointing to `https://<host>/slack/commands` and set `SLACK_SIGNING_SECRET`. Usage: `/mrr`, `/mrr mtd`, `/mrr 2026-10 public`, `/mrr acme week`. Requests are verified (v0 HMAC with a 5-minute replay window and secret rotation), acknowledged within Slack's 3-second limit, and answered through `response_url`.

## AI summary (optional)

With any AI key (`GEMINI_API_KEY`, `GROQ_API_KEY`, ...), the summary is written by the **multi-model fallback router** (`src/ai/`: Gemini → Groq → NVIDIA → OpenRouter → Ollama, with timeouts, cooldowns and hedging). The model gets precomputed facts only, and **its answer is rejected if it contains any number that is not in the facts**. In that case the next model is tried, and the last resort is the rule-based summary, so a report never contains an invented figure and is never blocked by an AI outage. Without keys, the rule-based summary is used (benchmarks, churn reasons, payments to recover, saves to attempt, trials ending).

## HTTP API (`serve`)

| Route | |
|---|---|
| `GET /health` | Status, clients, and AI model states. |
| `GET /api/report?period=&client=&format=json\|md\|text\|slack\|customers.csv\|trend.csv` | Bearer `API_TOKEN`. |
| `POST /api/report/send` `{client, period}` | Bearer `API_TOKEN`. Builds and posts to Slack. |
| `POST /slack/commands` | Slack slash command (signed). |

## Agency mode (several SaaS clients)

Copy `examples/clients.example.json` to `clients.json`. Each client has its own Stripe key, webhooks, currency, timezone, history source, gross margin and schedules. Secrets stay in env vars (`"env:ACME_STRIPE_KEY"`). Slash commands are routed by Slack channel or team ID, or by `/mrr <client>`. Use `report --all` for every client.

## Deploy

- **Docker:** `docker build -t saasmetrics . && docker run -d --env-file .env -v saasmetrics:/data -p 8787:8787 saasmetrics` (health check included; Slack needs HTTPS for the slash command).
- **No server:** `examples/monthly-report.yml` runs the monthly report from GitHub Actions.

## Project layout

```
bin/saasmetrics.ts      CLI
src/stripe/             REST client (pagination, retries), zod schemas, MRR math
src/sources/            Stripe -> dataset (subscriptions / invoices), demo data generator
src/metrics.ts          movement engine and rates          src/report.ts   full report
src/insights.ts         rule + grounded AI summary          src/ai/         multi-model fallback router
src/format/             text, markdown, Slack Block Kit, CSV
src/slack.ts            webhooks, signature verification   src/server.ts   Express API + /mrr
src/scheduler.ts        cron per client, catch-up, retries  src/store.ts    SQLite exactly-once log
```

## License

MIT
