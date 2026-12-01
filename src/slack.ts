// Slack delivery (incoming webhooks / response_url) and request signature verification (slash commands).
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { SlackMessage } from './format/slack.ts';

export class SlackError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'SlackError';
    this.status = status;
  }
}

/** hooks.slack.com/services/T000/B000/XXXX -> hooks.slack.com/services/T000/B000/*** */
export function redactWebhook(url: string): string {
  return url.replace(/(hooks\.slack\.com\/(?:services|workflows|triggers)\/[^/\s]+\/[^/\s]+\/)[^\s/]+/g, '$1***');
}

export interface SendOptions {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
  timeoutMs?: number;
}

/**
 * POST a message to a Slack incoming webhook or response_url.
 * Retries 429 (honouring Retry-After) and 5xx; if Slack rejects the blocks, resends as plain text so the
 * founder still gets the numbers.
 */
export async function postToSlack(url: string, message: SlackMessage | { text: string; [k: string]: unknown }, opts: SendOptions = {}): Promise<void> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const maxRetries = opts.maxRetries ?? 3;
  let body: Record<string, unknown> = { ...message };
  let triedPlain = false;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
      });
    } catch (err) {
      if (attempt >= maxRetries) throw new SlackError(`Slack unreachable (${redactWebhook(url)}): ${(err as Error).message}`, 0);
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    const text = await res.text().catch(() => '');
    if (res.ok) return;
    if (res.status === 429 && attempt < maxRetries) {
      const ra = Number(res.headers.get('retry-after'));
      await sleep((Number.isFinite(ra) && ra > 0 ? ra : 2 ** attempt) * 1000);
      continue;
    }
    if (res.status >= 500 && attempt < maxRetries) {
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (res.status === 400 && /invalid_blocks|invalid_attachments|too_many/.test(text) && !triedPlain && 'blocks' in body) {
      triedPlain = true;
      const { blocks: _b, ...rest } = body;
      body = { ...rest, text: `${String(body.text ?? '')}\n_(rich layout rejected by Slack: ${text})_` };
      continue;
    }
    const hint: Record<string, string> = {
      no_service: 'the webhook was revoked or the app uninstalled — create a new incoming webhook',
      channel_not_found: 'the channel no longer exists',
      channel_is_archived: 'the channel is archived',
      action_prohibited: 'a workspace admin restricted posting to this channel',
      invalid_token: 'the webhook URL is wrong',
      expired_url: 'this response_url expired (they last 30 minutes)',
    };
    throw new SlackError(`Slack ${res.status} ${text}${hint[text] ? ` — ${hint[text]}` : ''} (${redactWebhook(url)})`, res.status);
  }
}

export interface DeliveryResult {
  delivered: number;
  failed: { url: string; error: string }[];
}

/** Fan out to several webhooks (e.g. founder channel + investor-updates channel). Success = at least one. */
export async function broadcast(urls: string[], message: SlackMessage, opts: SendOptions = {}): Promise<DeliveryResult> {
  const results = await Promise.allSettled(urls.map((u) => postToSlack(u, message, opts)));
  const failed: DeliveryResult['failed'] = [];
  results.forEach((r, i) => {
    if (r.status === 'rejected') failed.push({ url: redactWebhook(urls[i]!), error: (r.reason as Error).message });
  });
  return { delivered: urls.length - failed.length, failed };
}

/**
 * Verify X-Slack-Signature (v0) over the raw body. Several secrets may be given (rotation / several apps).
 * https://api.slack.com/authentication/verifying-requests-from-slack
 */
export function verifySlackSignature(
  secrets: string[],
  timestamp: string | undefined,
  signature: string | undefined,
  rawBody: string,
  nowMs = Date.now(),
  toleranceSec = 300,
): { ok: true } | { ok: false; reason: string } {
  if (!secrets.length) return { ok: false, reason: 'SLACK_SIGNING_SECRET not configured' };
  if (!timestamp || !signature) return { ok: false, reason: 'missing signature headers' };
  const ts = Number(timestamp);
  if (!Number.isInteger(ts)) return { ok: false, reason: 'bad timestamp' };
  if (Math.abs(nowMs / 1000 - ts) > toleranceSec) return { ok: false, reason: 'stale timestamp (possible replay)' };
  const given = Buffer.from(signature);
  for (const secret of secrets) {
    const expected = Buffer.from(`v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`);
    if (expected.length === given.length && timingSafeEqual(expected, given)) return { ok: true };
  }
  return { ok: false, reason: 'signature mismatch' };
}

/** Build valid Slack headers for a body (tests and the `simulate-slash` command). */
export function signSlackRequest(secret: string, rawBody: string, nowMs = Date.now()): { timestamp: string; signature: string } {
  const timestamp = String(Math.floor(nowMs / 1000));
  const signature = `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`;
  return { timestamp, signature };
}
