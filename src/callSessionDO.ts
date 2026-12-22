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

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      server.binaryType = 'arraybuffer';
      server.accept();

      if (!this.session || this.session.phase === 'ended') {
        this.session = new CallSession(callUuid, getCharacter(), log, {}, openWorkerSocket);
        log.info({ stage: 'call', event: 'session_created' }, 'Call session created');
      }
      log.info({ stage: 'plivo_ws', event: 'connected' }, 'Plivo media WebSocket connected');
      this.session.attachStream(new PlivoStream(wrapStandardWebSocket(server), log));
      return new Response(null, { status: 101, webSocket: client });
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
