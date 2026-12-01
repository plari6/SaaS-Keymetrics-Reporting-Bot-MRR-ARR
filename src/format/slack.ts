// Slack Block Kit message for the report (incoming webhooks and slash command replies).
import { formatMoney, formatPct } from '../money.ts';
import type { Report } from '../report.ts';
import { MOVEMENT_LABEL, periodTitle, ratio, shortDate, sparkline } from './common.ts';

export interface SlackMessage {
  text: string;
  blocks: Record<string, unknown>[];
  unfurl_links?: boolean;
}

/** Escape user text for Slack mrkdwn. */
export function slackEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function trunc(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function pctChange(cur: number, prev: number): string {
  if (Math.abs(prev) < 0.005) return '';
  const pct = (cur - prev) / Math.abs(prev);
  if (Math.abs(pct) < 0.0005) return ' · flat';
  return ` · ${pct > 0 ? ':arrow_up_small:' : ':arrow_down_small:'} ${formatPct(pct, { sign: true })}`;
}

function ppChange(cur: number | null, prev: number | null, lowerIsBetter: boolean): string {
  if (cur == null || prev == null) return '';
  const pp = (cur - prev) * 100;
  if (Math.abs(pp) < 0.05) return ' · flat';
  const good = lowerIsBetter ? pp < 0 : pp > 0;
  return ` · ${good ? ':large_green_circle:' : ':red_circle:'} ${pp > 0 ? '+' : ''}${pp.toFixed(1)} pts`;
}

function stripeLink(r: Report, path: string, label: string): string {
  const base = `https://dashboard.stripe.com${r.livemode === false ? '/test' : ''}`;
  return `<${base}/${path}|${slackEscape(label)}>`;
}

export function formatSlack(r: Report): SlackMessage {
  const c = r.current;
  const p = r.previous;
  const $ = (n: number, sign = false) => formatMoney(n, r.currency, { sign });
  const realStripe = r.source.startsWith('stripe');
  const blocks: Record<string, unknown>[] = [];
  const mrkdwn = (text: string) => ({ type: 'mrkdwn', text: trunc(text, 2000) });
  const section = (text: string) => blocks.push({ type: 'section', text: { type: 'mrkdwn', text: trunc(text, 3000) } });

  blocks.push({ type: 'header', text: { type: 'plain_text', text: trunc(`:bar_chart: SaaS metrics — ${periodTitle(r)}`, 150), emoji: true } });
  const ctx = [`${r.source}`, r.currency.toUpperCase()];
  if (r.livemode === false) ctx.push(':test_tube: Stripe test mode');
  blocks.push({ type: 'context', elements: [mrkdwn(ctx.join('  ·  '))] });

  if (r.insights) section(`*${slackEscape(r.insights.headline)}*`);

  blocks.push({
    type: 'section',
    fields: [
      mrkdwn(`*MRR*\n${$(c.closingMrr)}${pctChange(c.closingMrr, c.openingMrr)}`),
      mrkdwn(`*ARR*\n${$(c.arr)}`),
      mrkdwn(`*Net new MRR*\n${$(c.netNewMrr, true)} _(prev ${$(p.netNewMrr, true)})_`),
      mrkdwn(`*Paying customers*\n${c.closingCustomers} (${c.closingCustomers - c.openingCustomers >= 0 ? '+' : ''}${c.closingCustomers - c.openingCustomers})`),
      mrkdwn(`*ARPU*\n${$(c.arpu)}${pctChange(c.arpu, p.arpu)}`),
      mrkdwn(`*Customer churn*\n${formatPct(c.customerChurnRate)}${ppChange(c.customerChurnRate, p.customerChurnRate, true)}`),
      mrkdwn(`*Gross MRR churn*\n${formatPct(c.grossMrrChurnRate)}${ppChange(c.grossMrrChurnRate, p.grossMrrChurnRate, true)}`),
      mrkdwn(`*NRR*\n${formatPct(c.nrr)}`),
      mrkdwn(`*Quick ratio*\n${ratio(c.quickRatio)}`),
      mrkdwn(`*LTV (est.)*\n${r.ltv == null ? 'n/a' : $(r.ltv)}`),
    ],
  });

  const m = c.movements;
  const mv = (emoji: string, label: string, amount: number, n: number) => `${emoji} ${label}: *${$(amount, true)}*${n ? ` (${n})` : ''}`;
  section(
    [
      '*MRR movements*',
      mv(':large_green_circle:', 'New', m.new.mrr, m.new.customers),
      mv(':arrow_up:', 'Expansion', m.expansion.mrr, m.expansion.customers),
      mv(':recycle:', 'Reactivation', m.reactivation.mrr, m.reactivation.customers),
      mv(':arrow_down:', 'Contraction', -m.contraction.mrr, m.contraction.customers),
      mv(':red_circle:', 'Churn', -m.churn.mrr, m.churn.customers),
      `= Net new *${$(c.netNewMrr, true)}*  (${$(c.openingMrr)} → ${$(c.closingMrr)})`,
    ].join('\n'),
  );

  if (r.trend.length > 1) {
    const first = r.trend[0]!;
    const last = r.trend.at(-1)!;
    section(`*MRR trend, ${r.trend.length} months*\n\`${sparkline(r.trend.map((t) => t.mrr))}\`  ${$(first.mrr)} (${first.key}) → ${$(last.mrr)} (${last.key})`);
  }

  const movers = (list: typeof r.topWins) =>
    list.map((x) => `• ${realStripe ? stripeLink(r, `customers/${x.customerId}`, trunc(x.name, 40)) : slackEscape(trunc(x.name, 40))} — ${MOVEMENT_LABEL[x.type]} *${$(x.delta, true)}* _${slackEscape(trunc(x.plan, 30))}_`).join('\n');
  if (r.topWins.length) section(`*:trophy: Top wins*\n${movers(r.topWins)}`);
  if (r.topLosses.length) section(`*:warning: Top losses*\n${movers(r.topLosses)}`);

  const a = r.atRisk;
  if (a.pastDue.count || a.scheduled.count || a.trials.count) {
    const lines = ['*:rotating_light: At risk now*'];
    if (a.pastDue.count) {
      lines.push(`Past due: *${$(a.pastDue.mrr)}* MRR (${a.pastDue.count}) ${realStripe ? stripeLink(r, 'subscriptions?status=past_due', 'open in Stripe') : ''}`);
      for (const i of a.pastDue.items.slice(0, 3)) lines.push(`   • ${slackEscape(trunc(i.name, 40))} ${$(i.mrr)}`);
    }
    if (a.scheduled.count) {
      lines.push(`Scheduled to cancel: *${$(a.scheduled.mrr)}* MRR (${a.scheduled.count})`);
      for (const i of a.scheduled.items.slice(0, 3)) lines.push(`   • ${slackEscape(trunc(i.name, 40))} ${$(i.mrr)}${i.date ? ` on ${shortDate(i.date, r.period.tz)}` : ''}`);
    }
    if (a.trials.count) lines.push(`Trials: ${a.trials.count} (${$(a.trials.potentialMrr)} potential MRR, ${a.trials.endingSoon} ending in 7 days)`);
    section(lines.join('\n'));
  }

  if (r.churnReasons.length) {
    section(`*Why customers left*\n${r.churnReasons.slice(0, 5).map((x) => `• ${slackEscape(x.reason)}: ${x.customers} (${$(x.mrr)})`).join('\n')}`);
  }

  if (r.insights?.bullets.length) {
    blocks.push({ type: 'divider' });
    section(`*${r.insights.source === 'ai' ? ':brain: Summary' : ':memo: Summary'}*\n${r.insights.bullets.map((b) => `• ${slackEscape(b)}`).join('\n')}`);
  }
  if (r.warnings.length) blocks.push({ type: 'context', elements: [mrkdwn(r.warnings.map((w) => `:warning: ${slackEscape(w)}`).join('\n'))] });

  const text = r.insights?.headline ?? `MRR ${$(c.closingMrr)} · ARR ${$(c.arr)} · churn ${formatPct(c.customerChurnRate)} — ${periodTitle(r)}`;
  return { text: trunc(text, 3000), blocks: blocks.slice(0, 50), unfurl_links: false };
}
