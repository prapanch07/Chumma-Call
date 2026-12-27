/**
 * One Durable Object per phone call (addressed by `idFromName(CallUUID)`).
 *
 * A call spans several independent HTTP requests (answer webhook, media WebSocket, hangup
 * webhook) that may land on different Worker isolates. Routing everything for a CallUUID to the
 * same Durable Object gives the call one home for its state: the Plivo media socket, the STT
 * socket, timers and conversation history. Calls are therefore fully isolated from each other.
 *
 * The standard WebSocket API (`accept()`, not hibernation) is used deliberately: the object also
 * holds an outbound STT WebSocket and timers, neither of which can hibernate, and both keep the
 * object alive for the duration of the call.
 */
import { DurableObject } from 'cloudflare:workers';
import { initConfig, config } from './config.js';
import { getCharacter } from './character.js';
import { logger, setLogLevel } from './logger.js';
import { CallSession } from './call/session.js';
import { PlivoStream } from './call/plivoStream.js';
import { openWorkerSocket, wrapStandardWebSocket } from './platform/socket.js';
import { sanitizeScenario, type CallScenario } from './util/scenario.js';

/** Live call status shown on the dashboard (stored in the `req:<RequestUUID>` object). */
export interface CallStatusUpdate {
  state: 'ringing' | 'answered' | 'ended';
  callStatus?: string;
  answered?: boolean;
  hangupCause?: string;
  hangupSource?: string;
  durationSec?: number;
}
type StoredStatus = CallStatusUpdate & { at: number; answeredAt?: number };

/** Webhooks can arrive out of order; a status never moves backwards. */
const STATE_RANK: Record<CallStatusUpdate['state'], number> = { ringing: 1, answered: 2, ended: 3 };

export class CallSessionDO extends DurableObject<Env> {
  private session?: CallSession;

  override async fetch(request: Request): Promise<Response> {
    initConfig(this.env as unknown as Record<string, unknown>);
    setLogLevel(config.logLevel);
    const url = new URL(request.url);

    // Plivo media stream (already signature-checked by the Worker).
    if (url.pathname.startsWith('/ws/call/')) {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }
      const callUuid = decodeURIComponent(url.pathname.slice('/ws/call/'.length));
      const log = logger.child({ callUuid });

      // Read storage BEFORE accept(): once the socket is accepted, an await here would let Plivo's
      // first messages (the `start` event) arrive before any listener is attached.
      const needSession = !this.session || this.session.phase === 'ended';
      const scenario = needSession ? ((await this.ctx.storage.get<CallScenario>('scenario')) ?? {}) : {};

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      server.binaryType = 'arraybuffer';
      server.accept();

      let session = this.session;
      if (needSession || !session) {
        session = this.session = new CallSession(callUuid, getCharacter(), log, openWorkerSocket, scenario);
        log.info(
          { stage: 'call', event: 'session_created', hasTargetName: !!scenario.targetName, hasCallerName: !!scenario.callerName, hasReason: !!scenario.reason },
          'Call session created',
        );
      }
      log.info({ stage: 'plivo_ws', event: 'connected' }, 'Plivo media WebSocket connected');
      session.attachStream(new PlivoStream(wrapStandardWebSocket(server), log));
      return new Response(null, { status: 101, webSocket: client });
    }

    // Forwarded by the answer webhook (before the stream opens): the dashboard scenario, plus who
    // was called. Its presence also marks the call as one this app made (for the Recordings page).
    if (url.pathname === '/answered' && request.method === 'POST') {
      const body = (await request.json()) as { scenario?: Record<string, unknown>; to?: string };
      await this.ctx.storage.put({ scenario: sanitizeScenario(body.scenario ?? {}), to: String(body.to ?? '').slice(0, 20) });
      return new Response('ok');
    }

    // Read back by the dashboard's Recordings page; 404 for calls this app did not make.
    if (url.pathname === '/answered' && request.method === 'GET') {
      const stored = await this.ctx.storage.get<CallScenario | string>(['scenario', 'to']);
      if (!stored.has('to')) return new Response('unknown call', { status: 404 });
      return Response.json({ ...(stored.get('scenario') as CallScenario), to: stored.get('to') });
    }

    // Live status for the dashboard (only used on `req:<RequestUUID>` objects).
    if (url.pathname === '/status' && request.method === 'POST') {
      const update = (await request.json()) as CallStatusUpdate;
      const prev = await this.ctx.storage.get<StoredStatus>('status');
      if (prev && STATE_RANK[prev.state] > STATE_RANK[update.state]) return new Response('stale');
      const now = Date.now();
      await this.ctx.storage.put<StoredStatus>('status', {
        ...prev,
        ...update,
        at: now,
        answeredAt: update.state === 'answered' ? now : prev?.answeredAt,
      });
      return new Response('ok');
    }
    if (url.pathname === '/status' && request.method === 'GET') {
      return Response.json((await this.ctx.storage.get<StoredStatus>('status')) ?? { state: 'queued' });
    }

    // Hangup / stream-failure notification forwarded from the status webhook.
    if (url.pathname === '/end' && request.method === 'POST') {
      const { reason, hangup } = (await request.json()) as { reason?: string; hangup?: boolean };
      await this.session?.end(reason ?? 'ended', !!hangup);
      return new Response('ok');
    }

    return new Response('Not found', { status: 404 });
  }
}
