/**
 * Plivo Voice integration: outbound calls, hangup, <Stream> XML and webhook signature checks.
 *
 * Docs (checked 2026-12-21):
 *  - Calls API:        https://plivo.com/docs/voice/api/calls
 *  - Stream XML:       https://plivo.com/docs/voice-agents/audio-streaming/xml/stream
 *  - Stream protocol:  https://plivo.com/docs/voice-agents/audio-streaming/concepts/audio-streaming-reference
 *  - Signature V3:     https://plivo.com/docs/voice/concepts/signature-validation
 *
 * The REST API is called with plain fetch (one endpoint each), so the heavy `plivo` SDK is not needed.
 */
import crypto from 'node:crypto';
import { config } from '../config.js';
import { basicAuth } from '../util/auth.js';

export class PlivoApiError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    /** Machine-readable reason we derived from the response, for the /call error body. */
    readonly reason: 'auth_failed' | 'insufficient_credit' | 'forbidden' | 'invalid_request' | 'rate_limited' | 'unavailable' | 'unknown',
  ) {
    super(message);
    this.name = 'PlivoApiError';
  }
}

function accountUrl(path: string): string {
  return `${config.plivo.apiBase}/v1/Account/${encodeURIComponent(config.plivo.authId)}${path}`;
}

function classify(status: number, text: string): PlivoApiError['reason'] {
  if (status === 401) return 'auth_failed';
  if (/credit|balance|insufficient|fund/i.test(text)) return 'insufficient_credit';
  if (status === 402) return 'insufficient_credit';
  if (status === 403) return 'forbidden';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'unavailable';
  if (status === 400 || status === 404 || status === 422) return 'invalid_request';
  return 'unknown';
}

async function plivoFetch<T>(method: string, path: string, body?: unknown, timeoutMs = 10000): Promise<T> {
  let res: Response;
  try {
    res = await fetch(accountUrl(path), {
      method,
      headers: {
        Authorization: basicAuth(config.plivo.authId, config.plivo.authToken),
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new PlivoApiError(`Network error calling Plivo: ${(err as Error).message}`, 0, 'unavailable');
  }
  const text = await res.text();
  let parsed: unknown = undefined;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = text;
  }
  if (!res.ok) {
    const errField = parsed && typeof parsed === 'object' && 'error' in parsed ? (parsed as { error: unknown }).error : undefined;
    const msg: string = (errField !== undefined ? (typeof errField === 'string' ? errField : JSON.stringify(errField)) : '') || text || res.statusText;
    throw new PlivoApiError(`Plivo ${method} ${path} failed (${res.status}): ${msg}`, res.status, classify(res.status, msg));
  }
  return parsed as T;
}

interface MakeCallResult {
  message: string;
  request_uuid: string;
  api_id: string;
}

/**
 * Place an outbound call. Plivo answers immediately with `request_uuid` only; the CallUUID arrives
 * later in the ring/answer/hangup webhooks (which also carry RequestUUID so we can correlate).
 */
export async function makeOutboundCall(to: string, baseUrl: string, answerQuery?: string): Promise<MakeCallResult> {
  const base = baseUrl;
  return plivoFetch<MakeCallResult>('POST', '/Call/', {
    from: config.plivo.phoneNumber,
    to,
    // Extra per-call data rides on the answer URL; Plivo signs the full URL including the query.
    answer_url: `${base}/webhooks/plivo/answer${answerQuery ? `?${answerQuery}` : ''}`,
    answer_method: 'POST',
    ring_url: `${base}/webhooks/plivo/status`,
    ring_method: 'POST',
    hangup_url: `${base}/webhooks/plivo/status`,
    hangup_method: 'POST',
    time_limit: config.plivo.callTimeLimitSec,
    ring_timeout: config.plivo.ringTimeoutSec,
  });
}

/** Hang up a live call. 404 means it is already gone, which is fine. */
export async function hangupCall(callUuid: string): Promise<void> {
  try {
    await plivoFetch('DELETE', `/Call/${encodeURIComponent(callUuid)}/`, undefined, 5000);
  } catch (err) {
    if (err instanceof PlivoApiError && err.httpStatus === 404) return;
    throw err;
  }
}

/** Cheap authenticated call used by the self-check script to verify credentials and balance. */
export async function getAccount(): Promise<{ cash_credits?: string; account_type?: string; name?: string }> {
  return plivoFetch('GET', '/');
}

// ---------------------------------------------------------------------------------------------
// Recordings (https://www.plivo.com/docs/voice/api/recordings)
// ---------------------------------------------------------------------------------------------

export interface PlivoRecording {
  recording_id: string;
  call_uuid: string;
  recording_url: string;
  recording_format?: string;
  recording_duration_ms?: string | number;
  add_time: string;
  from_number?: string;
  to_number?: string;
}

/**
 * Newest recordings first, one page (Plivo caps `limit` at 20). Without a time filter Plivo only
 * searches 7 days, and a time filter may span at most 30 days, so ask for the last 30 days.
 */
export async function listRecordings(limit: number, offset: number): Promise<{ meta: { next: string | null }; objects: PlivoRecording[] }> {
  const since = new Date(Date.now() - 30 * 86_400_000 + 60_000).toISOString().slice(0, 19).replace('T', ' ');
  const q = new URLSearchParams({ limit: String(limit), offset: String(offset), add_time__gt: since });
  return plivoFetch('GET', `/Recording/?${q}`);
}

/**
 * The audio of one recording. Fetched server-side with the account credentials, so it works
 * whether or not "HTTP Auth on recordings" is enabled in the Plivo console, and the raw Plivo
 * media URL is never handed to the browser. Range is forwarded so players can seek.
 */
export async function fetchRecordingAudio(recordingId: string, range: string | null): Promise<Response> {
  const rec = await plivoFetch<PlivoRecording>('GET', `/Recording/${encodeURIComponent(recordingId)}/`);
  const media = new URL(rec.recording_url);
  if (media.protocol !== 'https:' || !/(^|\.)plivo\.com$/.test(media.hostname)) {
    throw new PlivoApiError('Unexpected recording URL host', 502, 'unknown');
  }
  return fetch(media, {
    headers: { Authorization: basicAuth(config.plivo.authId, config.plivo.authToken), ...(range ? { Range: range } : {}) },
  });
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/**
 * Public wss:// URL of our media WebSocket for a call. This exact string is what Plivo signs.
 * `baseUrl` is the Worker's public https:// origin.
 */
export function streamUrlFor(callUuid: string, baseUrl: string): string {
  return `${baseUrl.replace(/^https:/, 'wss:')}/ws/call/${encodeURIComponent(callUuid)}`;
}

/**
 * Answer XML: open one bidirectional stream carrying the callee's audio as 8 kHz μ-law.
 * - bidirectional="true": we can send playAudio/clearAudio/checkpoint back on the same socket.
 *   (With bidirectional streams audioTrack must be "inbound" — the default.)
 * - keepCallAlive="true": the Stream runs exclusively (XML after it waits until the socket closes).
 *   There is no XML after it, so closing our socket ends the call — no orphan calls if we die.
 * - noiseCancellation: Plivo-side noise suppression on the callee audio, which helps the STT.
 * - contentType is set explicitly because the docs disagree on its default.
 * - extraHeaders lets us cross-check the call on the `start` event ([A-Za-z0-9] values only).
 */
export function buildStreamXml(callUuid: string, baseUrl: string): string {
  const url = streamUrlFor(callUuid, baseUrl);
  const statusUrl = `${baseUrl}/webhooks/plivo/status`;
  const sessionKey = callUuid.replace(/[^A-Za-z0-9]/g, '');
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<Response>\n` +
    // Background recording of the whole call; Plivo moves straight on to the <Stream>.
    (config.plivo.recordCalls
      ? `  <Record recordSession="true" redirect="false" fileFormat="mp3" recordChannelType="mono" maxLength="${config.plivo.callTimeLimitSec}"/>\n`
      : '') +
    `  <Stream bidirectional="true" keepCallAlive="true" contentType="audio/x-mulaw;rate=8000"` +
    ` streamTimeout="${config.plivo.callTimeLimitSec}"` +
    (config.plivo.noiseCancellation ? ` noiseCancellation="true" noiseCancellationLevel="85"` : '') +
    ` statusCallbackUrl="${xmlEscape(statusUrl)}" statusCallbackMethod="POST"` +
    ` extraHeaders="sessionKey=${sessionKey}">${xmlEscape(url)}</Stream>\n` +
    `</Response>\n`
  );
}

/** XML that simply ends the call (used when we cannot serve a session). */
export function buildHangupXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Hangup/>\n</Response>\n`;
}

// ---------------------------------------------------------------------------------------------
// Signature V3 validation
// ---------------------------------------------------------------------------------------------

function hmacB64(data: string): string {
  return crypto.createHmac('sha256', config.plivo.authToken).update(data, 'utf8').digest('base64');
}

/** Timing-safe compare against each comma-separated signature (one per active Auth Token). */
function matchesAny(header: string, expected: string): boolean {
  const exp = Buffer.from(expected);
  return header.split(',').some((v) => {
    const got = Buffer.from(v.trim());
    return got.length === exp.length && crypto.timingSafeEqual(got, exp);
  });
}

/**
 * HTTP webhook signature (POST). Mirrors the official SDK (`plivo/dist/utils/v3Security.js`):
 *   base = scheme://host[:port]/path + "?" + sortedQuery (+ "." when there was a query)
 *   signed = base + concat(sorted name+value of POST params) + "." + nonce
 * `url` must be the PUBLIC url Plivo called (the tunnel URL), not the localhost one we see.
 */
export function verifyWebhookSignature(
  url: string,
  params: Record<string, string | string[]>,
  headers: Record<string, string | string[] | undefined>,
): boolean {
  const sig = headerValue(headers['x-plivo-signature-v3']);
  const nonce = headerValue(headers['x-plivo-signature-v3-nonce']);
  if (!sig || !nonce) return false;

  const u = new URL(url);
  const q = new Map<string, string[]>();
  for (const [k, v] of u.searchParams) q.set(k, [...(q.get(k) ?? []), v]);
  const sortedQuery = [...q.keys()]
    .sort()
    .flatMap((k) => (q.get(k) ?? []).sort().map((v) => `${k}=${v}`))
    .join('&');
  const hasParams = Object.keys(params).length > 0;

  let base = `${u.protocol}//${u.host}${u.pathname}`;
  if (sortedQuery.length > 0 || hasParams) base += `?${sortedQuery}`;
  if (sortedQuery.length > 0 && hasParams) base += '.';

  const paramString = Object.keys(params)
    .sort()
    .flatMap((k) => {
      const v = params[k];
      return Array.isArray(v) ? [...v].sort().map((x) => `${k}${x}`) : [`${k}${v}`];
    })
    .join('');

  return matchesAny(sig, hmacB64(`${base}${paramString}.${nonce}`));
}

/**
 * WebSocket upgrade signature for audio streams: HMAC over `canonicalStreamUrl + "." + nonce`,
 * where the canonical URL is the stream URL exactly as configured in <Stream>, path URL-decoded,
 * query URL-decoded and sorted. (Format in effect since 2026-11-23.)
 */
export function verifyStreamSignature(
  configuredStreamUrl: string,
  headers: Record<string, string | string[] | undefined>,
): boolean {
  const sig = headerValue(headers['x-plivo-signature-v3']);
  const nonce = headerValue(headers['x-plivo-signature-v3-nonce']);
  if (!sig || !nonce) return false;
  return matchesAny(sig, hmacB64(`${canonicalStreamUrl(configuredStreamUrl)}.${nonce}`));
}

function canonicalStreamUrl(streamUrl: string): string {
  const [withoutFragment = ''] = streamUrl.split('#');
  const qi = withoutFragment.indexOf('?');
  const base = qi === -1 ? withoutFragment : withoutFragment.slice(0, qi);
  const rawQuery = qi === -1 ? '' : withoutFragment.slice(qi + 1);
  const params = new Map<string, string>();
  for (const [k, v] of new URLSearchParams(rawQuery)) if (!params.has(k)) params.set(k, v);
  const query = [...params.keys()].sort().map((k) => `${k}=${params.get(k)}`).join('&');
  return decodeURIComponent(base) + (query ? `?${query}` : '');
}

function headerValue(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}
