/**
 * Cloudflare Worker entry point: the call server. The dashboard is a static site on Cloudflare
 * Pages (DASHBOARD_URL) that calls /api/* cross-origin.
 *
 *   GET  /                         dashboard (static asset, same file as the Pages site)
 *   POST /api/call                 start an outbound call   (dashboard; DASHBOARD_TOKEN if set)
 *   GET  /api/call/:requestUuid    live status of a call placed from the dashboard (polled)
 *   GET  /api/recordings           recorded calls, newest first (DASHBOARD_TOKEN if set)
 *   GET  /api/recordings/:id/audio one recording's mp3, proxied from Plivo (DASHBOARD_TOKEN if set)
 *   POST /webhooks/plivo/answer    answer_url → <Stream> XML (Plivo, signed)
 *   POST /webhooks/plivo/status    ring/hangup + stream status (Plivo, signed)
 *   GET  /health                   liveness
 *   WS   /ws/call/:callUuid        Plivo bidirectional media → that call's Durable Object (signed upgrade)
 */
import crypto from 'node:crypto';
import { initConfig, config } from './config.js';
import { getCharacter } from './character.js';
import { logger, maskPhone, setLogLevel } from './logger.js';
import {
  buildHangupXml,
  buildStreamXml,
  fetchRecordingAudio,
  listRecordings,
  makeOutboundCall,
  PlivoApiError,
  streamUrlFor,
  verifyStreamSignature,
  verifyWebhookSignature,
} from './services/plivo.js';
import { validatePhone } from './util/phone.js';
import type { CallStatusUpdate } from './callSessionDO.js';
import { decodeScenario, encodeScenario, isEmptyScenario, sanitizeScenario, type CallScenario } from './util/scenario.js';

export { CallSessionDO } from './callSessionDO.js';

type Params = Record<string, string | string[]>;

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

const xml = (body: string): Response => new Response(body, { headers: { 'Content-Type': 'application/xml' } });

function headersObject(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  req.headers.forEach((v, k) => (out[k.toLowerCase()] = v));
  return out;
}

/** Plivo webhooks are form-encoded; accept JSON too in case that ever changes. */
async function readParams(req: Request): Promise<Params> {
  const type = req.headers.get('content-type') ?? '';
  const text = await req.text();
  if (type.includes('application/json')) {
    try {
      const o = JSON.parse(text) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]));
    } catch {
      return {};
    }
  }
  const out: Params = {};
  for (const [k, v] of new URLSearchParams(text)) {
    const prev = out[k];
    out[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
  }
  return out;
}

const str = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

/** Constant-time comparison for the dashboard token. */
function tokenMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * CORS for the dashboard: only the Pages site (and its preview deployments, and localhost for
 * development) may call the API from a browser. The preflight is cached for a day, so the extra
 * round trip happens at most once per day per browser.
 */
function allowedOrigin(origin: string | null, selfOrigin: string): string | null {
  if (!origin) return null;
  try {
    const o = new URL(origin);
    // Browsers send Origin on same-origin POSTs too: the dashboard served by this Worker itself.
    if (o.origin === selfOrigin) return origin;
    const dash = new URL(config.dashboardUrl);
    if (o.origin === dash.origin) return origin;
    if (o.protocol === 'https:' && o.hostname.endsWith(`.${dash.hostname}`)) return origin; // Pages previews
    if (o.hostname === 'localhost' || o.hostname === '127.0.0.1') return origin;
  } catch {
    /* malformed Origin */
  }
  return null;
}

function withCors(res: Response, origin: string | null): Response {
  if (!origin) return res;
  const r = new Response(res.body, res);
  r.headers.set('Access-Control-Allow-Origin', origin);
  r.headers.set('Vary', 'Origin');
  return r;
}

function callStub(env: Env, callUuid: string): DurableObjectStub {
  return env.CALL_SESSION.get(env.CALL_SESSION.idFromName(callUuid));
}

/** Tell a call's Durable Object to end the session (optionally hanging up via Plivo). */
async function endCallSession(env: Env, callUuid: string, reason: string, hangup: boolean): Promise<void> {
  await callStub(env, callUuid).fetch('https://do/end', { method: 'POST', body: JSON.stringify({ reason, hangup }) });
}

/**
 * Live call status for the dashboard, kept in a Durable Object named after Plivo's RequestUUID
 * (the only id the dashboard has; CallUUID only appears once the phone starts ringing).
 */
function statusStub(env: Env, requestUuid: string): DurableObjectStub {
  return env.CALL_SESSION.get(env.CALL_SESSION.idFromName(`req:${requestUuid}`));
}

async function setCallStatus(env: Env, requestUuid: string | undefined, update: CallStatusUpdate): Promise<void> {
  if (!requestUuid) return;
  await statusStub(env, requestUuid)
    .fetch('https://do/status', { method: 'POST', body: JSON.stringify(update) })
    .catch((err: Error) => logger.warn({ stage: 'call', event: 'status_store_failed', err: err.message }, 'Could not store call status'));
}

/** Plivo signs the public URL it called (including any query) plus the POST params. */
function webhookSignatureOk(request: Request, url: URL, base: string, params: Params): boolean {
  if (!config.plivo.verifySignatures) return true;
  if (verifyWebhookSignature(`${base}${url.pathname}${url.search}`, params, headersObject(request))) return true;
  logger.warn({ stage: 'webhook', path: url.pathname }, 'Invalid Plivo signature, rejected');
  return false;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      initConfig(env as unknown as Record<string, unknown>);
      setLogLevel(config.logLevel);
    } catch (err) {
      logger.error({ stage: 'config', err: (err as Error).message }, 'Configuration error');
      return json(500, { error: 'misconfigured', message: (err as Error).message });
    }

    const url = new URL(request.url);
    // The Worker's own public origin is what Plivo calls and signs, unless explicitly overridden.
    const base = config.publicBaseUrl || url.origin;
    const path = url.pathname;

    const corsOrigin = allowedOrigin(request.headers.get('origin'), url.origin);

    try {
      if ((path.startsWith('/api/') || path === '/health') && request.method === 'OPTIONS') {
        if (!corsOrigin) return new Response(null, { status: 403 });
        return new Response(null, {
          status: 204,
          headers: {
            'Access-Control-Allow-Origin': corsOrigin,
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
            'Access-Control-Max-Age': '86400',
            Vary: 'Origin',
          },
        });
      }

      if (path === '/health' && request.method === 'GET') {
        return withCors(json(200, {
          status: 'ok',
          app: 'Chumma Call',
          character: getCharacter().name,
          mode: config.character.profanity,
          model: config.gemini.model,
          passwordRequired: !!config.dashboardToken,
        }), corsOrigin);
      }

      if (path.startsWith('/api/')) {
        // A browser on another site can't use the API; non-browser clients (curl) send no Origin.
        if (request.headers.get('origin') && !corsOrigin) return json(403, { error: 'forbidden_origin', message: 'This page is not allowed to use the API.' });
        const denied = checkDashboardToken(request);
        if (denied) return withCors(denied, corsOrigin);

        if (path === '/api/call' && request.method === 'POST') return withCors(await startCall(request, base), corsOrigin);
        const live = /^\/api\/call\/([A-Za-z0-9-]+)$/.exec(path);
        if (live?.[1] && request.method === 'GET') {
          const res = await statusStub(env, live[1]).fetch('https://do/status');
          return withCors(json(200, await res.json()), corsOrigin);
        }
        if (path === '/api/recordings' && request.method === 'GET') return withCors(await recordings(url, env), corsOrigin);
        const audio = /^\/api\/recordings\/([A-Za-z0-9-]+)\/audio$/.exec(path);
        if (audio?.[1] && request.method === 'GET') return withCors(await recordingAudio(audio[1], request), corsOrigin);
        return withCors(json(404, { error: 'not_found' }), corsOrigin);
      }

      if (path === '/webhooks/plivo/answer' && request.method === 'POST') return await answer(request, url, base, env);

      if (path === '/webhooks/plivo/status' && request.method === 'POST') return await status(request, url, base, env);

      if (path.startsWith('/ws/call/')) {
        const callUuid = decodeURIComponent(path.slice('/ws/call/'.length));
        if (!callUuid) return new Response('Missing call id', { status: 400 });
        // Plivo signs the stream URL exactly as we configured it in <Stream>.
        if (config.plivo.verifySignatures && !verifyStreamSignature(streamUrlFor(callUuid, base), headersObject(request))) {
          logger.warn({ stage: 'plivo_ws', callUuid }, 'Invalid stream signature, upgrade rejected');
          return new Response('invalid signature', { status: 403 });
        }
        return callStub(env, callUuid).fetch(request);
      }

      return json(404, { error: 'not_found' });
    } catch (err) {
      logger.error({ stage: 'http', path, err: (err as Error).message }, 'Unhandled error');
      return json(500, { error: 'internal_error' });
    }
  },
} satisfies ExportedHandler<Env>;

/**
 * Optional password for every /api route: enforced only when DASHBOARD_TOKEN is set. Without it,
 * anyone who has the Worker URL can place calls and listen to recordings.
 */
function checkDashboardToken(request: Request): Response | null {
  if (!config.dashboardToken) return null;
  const auth = request.headers.get('authorization') ?? '';
  const given = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (tokenMatches(given, config.dashboardToken)) return null;
  logger.warn({ stage: 'api', path: new URL(request.url).pathname }, 'Rejected API request with a wrong or missing access password');
  return json(401, { error: 'unauthorized', message: 'Wrong access password.' });
}

async function startCall(request: Request, base: string): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return json(400, { error: 'invalid_json', message: 'Body must be JSON: {"phoneNumber":"+91..."}' });
  }
  const v = validatePhone(body.phoneNumber, config.plivo.phoneNumber);
  if (!v.ok) return json(400, { error: 'invalid_phone_number', message: v.error });

  const scenario = sanitizeScenario(body);
  const t0 = Date.now();
  try {
    const res = await makeOutboundCall(v.number, base, isEmptyScenario(scenario) ? undefined : `ctx=${encodeScenario(scenario)}`);
    logger.info(
      {
        stage: 'call',
        event: 'outbound_initiated',
        requestUuid: res.request_uuid,
        to: maskPhone(v.number),
        hasTargetName: !!scenario.targetName,
        hasCallerName: !!scenario.callerName,
        hasReason: !!scenario.reason,
        ms: Date.now() - t0,
      },
      'Outbound call initiated',
    );
    return json(201, { requestUuid: res.request_uuid, status: 'queued', to: v.number, character: getCharacter().name });
  } catch (err) {
    if (err instanceof PlivoApiError) {
      logger.error({ stage: 'call', event: 'outbound_failed', reason: err.reason, httpStatus: err.httpStatus, err: err.message }, 'Outbound call failed');
      const code = err.reason === 'insufficient_credit' ? 402 : err.reason === 'rate_limited' ? 429 : err.httpStatus === 400 ? 400 : 502;
      return json(code, { error: err.reason, message: err.message });
    }
    throw err;
  }
}

async function answer(request: Request, url: URL, base: string, env: Env): Promise<Response> {
  const p = await readParams(request);
  if (!webhookSignatureOk(request, url, base, p)) return json(403, { error: 'invalid signature' });
  const callUuid = str(p.CallUUID);
  if (!callUuid) {
    logger.warn({ stage: 'webhook' }, 'Answer webhook without CallUUID');
    return xml(buildHangupXml());
  }
  // Hand the dashboard's scenario (and who was called) to this call's Durable Object before the
  // media stream opens.
  const scenario = decodeScenario(url.searchParams.get('ctx'));
  await Promise.all([
    callStub(env, callUuid).fetch('https://do/answered', { method: 'POST', body: JSON.stringify({ scenario, to: str(p.To) }) }),
    setCallStatus(env, str(p.RequestUUID), { state: 'answered' }),
  ]);
  // Duplicate answer webhooks get the identical XML, so retries are harmless.
  logger.info(
    { stage: 'call', event: 'answered', callUuid, requestUuid: str(p.RequestUUID), callStatus: str(p.CallStatus), to: maskPhone(str(p.To)) },
    'Call answered, returning <Stream> XML',
  );
  return xml(buildStreamXml(callUuid, base));
}

async function status(request: Request, url: URL, base: string, env: Env): Promise<Response> {
  const p = await readParams(request);
  if (!webhookSignatureOk(request, url, base, p)) return json(403, { error: 'invalid signature' });
  const callUuid = str(p.CallUUID);
  const event = str(p.Event);
  const streamId = str(p.StreamID);

  // Stream status callback. Live events are named e.g. "StartStream", "ClearedAudio" (docs say
  // "started"/"failed"), so failure is matched loosely.
  if (streamId) {
    const failed = /fail/i.test(event ?? '');
    logger[failed ? 'error' : 'info'](
      { stage: 'plivo_ws', event: `stream_${event}`, callUuid, streamId, statusReason: str(p.StatusReason) },
      `Stream ${event}`,
    );
    if (failed && callUuid) await endCallSession(env, callUuid, 'stream_failed', true);
    return new Response('OK');
  }

  const callStatus = str(p.CallStatus);
  const ended = event === 'Hangup' || ['completed', 'failed', 'busy', 'no-answer', 'timeout', 'cancel'].includes(callStatus ?? '');
  if (ended) {
    const cause = str(p.HangupCause);
    logger[callStatus === 'completed' ? 'info' : 'warn'](
      { stage: 'call', event: 'hangup', callUuid, callStatus, hangupCause: cause, duration: str(p.Duration), billDuration: str(p.BillDuration), totalCost: str(p.TotalCost) },
      /credit/i.test(cause ?? '') ? 'Call ended: insufficient Plivo credit' : 'Call ended',
    );
    const answered = !!str(p.AnswerTime);
    await Promise.all([
      setCallStatus(env, str(p.RequestUUID), {
        state: 'ended',
        callStatus: callStatus ?? 'completed',
        answered,
        hangupCause: cause,
        hangupSource: str(p.HangupSource),
        durationSec: Number(str(p.Duration) ?? 0) || 0,
      }),
      // Only answered calls have a session; for the rest the object simply has nothing to end.
      callUuid && answered ? endCallSession(env, callUuid, `hangup:${cause ?? callStatus}`, false) : undefined,
    ]);
  } else {
    if (callStatus === 'ringing' || event === 'Ring') await setCallStatus(env, str(p.RequestUUID), { state: 'ringing' });
    logger.info({ stage: 'call', event: 'status', callUuid, requestUuid: str(p.RequestUUID), callEvent: event, callStatus }, `Call status: ${callStatus ?? event}`);
  }
  return new Response('OK');
}

/**
 * Recordings page: one page of Plivo recordings, keeping only calls this app made (their Durable
 * Object knows who was called and why). A page can therefore hold fewer than PAGE items.
 */
async function recordings(url: URL, env: Env): Promise<Response> {
  const PAGE = 20;
  const offset = Math.max(0, Number.parseInt(url.searchParams.get('offset') ?? '0', 10) || 0);
  try {
    const page = await listRecordings(PAGE, offset);
    const rows = await Promise.all(
      page.objects.map(async (r) => {
        const res = await callStub(env, r.call_uuid).fetch('https://do/answered').catch(() => null);
        if (!res?.ok) return null;
        const call = (await res.json()) as CallScenario & { to?: string };
        return {
          id: r.recording_id,
          to: call.to || r.to_number || null,
          startedAt: r.add_time,
          durationSec: Math.round(Number(r.recording_duration_ms ?? 0) / 1000),
          targetName: call.targetName ?? null,
          callerName: call.callerName ?? null,
          reason: call.reason ?? null,
        };
      }),
    );
    const more = !!page.meta.next || page.objects.length === PAGE;
    return json(200, { items: rows.filter(Boolean), nextOffset: more ? offset + page.objects.length : null });
  } catch (err) {
    if (!(err instanceof PlivoApiError)) throw err;
    logger.error({ stage: 'recordings', reason: err.reason, httpStatus: err.httpStatus, err: err.message }, 'Listing recordings failed');
    return json(502, { error: err.reason, message: 'Could not load recordings from Plivo.' });
  }
}

async function recordingAudio(recordingId: string, request: Request): Promise<Response> {
  try {
    const upstream = await fetchRecordingAudio(recordingId, request.headers.get('range'));
    if (!upstream.ok) return json(upstream.status === 404 ? 404 : 502, { error: 'audio_unavailable', message: 'Recording audio is not available.' });
    const headers = new Headers({ 'Content-Type': 'audio/mpeg', 'Cache-Control': 'private, max-age=3600' });
    for (const h of ['content-length', 'content-range', 'accept-ranges']) {
      const v = upstream.headers.get(h);
      if (v) headers.set(h, v);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch (err) {
    if (!(err instanceof PlivoApiError)) throw err;
    return json(err.httpStatus === 404 ? 404 : 502, { error: err.reason, message: 'Recording not found.' });
  }
}
