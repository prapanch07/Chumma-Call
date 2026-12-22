/**
 * Streaming speech-to-text with Plivo Speech-to-Text ("Mayna", model `mayna-v1`).
 *
 * Docs (checked 2026-12-21): https://plivo.com/docs/models/speech-to-text/api/realtime
 *
 * Why this provider: it is the only evaluated option with Malayalam AND Malayalam+English
 * code-switching (`language=multi&mayna_languages=ml,en`) on a live stream, and it accepts the
 * exact audio Plivo streams to us (raw μ-law, 8 kHz, mono). The 20 ms μ-law frames from Plivo are
 * forwarded byte-for-byte as binary WebSocket frames: no decoding, resampling or re-encoding.
 *
 * Protocol summary:
 *   wss://api.plivo.com/v1/Account/{auth_id}/STT/Realtime/?model=..&language=..&encoding=mulaw&sample_rate=8000
 *   Authorization: Basic base64(auth_id:auth_token) on the upgrade
 *   send: binary audio frames (20–100 ms, real-time pace), {"type":"KeepAlive"|"Finalize"|"CloseStream"}
 *   recv: Results{is_final,speech_final,channel.alternatives[0].transcript}, SpeechStarted, SpeechStopped,
 *         UtteranceEnd, Metadata, error
 *
 * The socket itself comes from a `SocketOpener` (Workers fetch-upgrade in production, `ws` in
 * local Node scripts), so this class is runtime-neutral.
 */
import { EventEmitter } from 'node:events';
import { config } from '../config.js';
import type { Logger } from '../logger.js';
import { UpgradeRefusedError, type DuplexSocket, type SocketOpener } from '../platform/socket.js';
import type { Timer } from '../util/signals.js';

export interface SttTranscript {
  text: string;
  isFinal: boolean;
  speechFinal: boolean;
  confidence?: number;
}

export interface SttEvents {
  transcript: [SttTranscript];
  speechStarted: [];
  speechStopped: [];
  utteranceEnd: [];
  /** Fatal for this STT stream (after reconnect attempts are exhausted). */
  error: [Error];
  closed: [];
}

const MAX_RECONNECTS = 3;
const KEEPALIVE_INTERVAL_MS = 4000;
const HANDSHAKE_TIMEOUT_MS = 8000;
/** Frames buffered while (re)connecting: 100 frames of 20 ms = 2 s. Older audio is dropped. */
const MAX_PENDING_FRAMES = 100;

export class SttStream extends EventEmitter<SttEvents> {
  private ws?: DuplexSocket;
  /** Incremented per connect attempt; events from older sockets are ignored. */
  private generation = 0;
  private pending: Uint8Array[] = [];
  private closedByUs = false;
  private reconnects = 0;
  private keepAliveTimer?: ReturnType<typeof setInterval>;
  private lastSendAt = 0;
  /** If `multi` + `ml,en` is refused, fall back to plain `ml` for the rest of the call. */
  private language = config.stt.language;
  private connectedOnce = false;
  framesSent = 0;

  constructor(
    private readonly log: Logger,
    private readonly openSocket: SocketOpener,
  ) {
    super();
  }

  private url(): string {
    const p = new URLSearchParams({
      model: config.stt.model,
      language: this.language,
      encoding: 'mulaw',
      sample_rate: '8000',
      interim_results: 'true',
      endpointing: String(config.stt.endpointingMs),
      utterance_end_ms: String(config.stt.utteranceEndMs),
      vad_events: 'true',
    });
    if (this.language === 'multi') p.set('mayna_languages', config.stt.languages);
    if (config.stt.keyterms) p.set('keyterm', config.stt.keyterms);
    return `wss://api.plivo.com/v1/Account/${encodeURIComponent(config.stt.authId)}/STT/Realtime/?${p.toString()}`;
  }

  connect(): void {
    void this.doConnect();
  }

  private async doConnect(): Promise<void> {
    const gen = ++this.generation;
    const started = performance.now();
    const auth = 'Basic ' + btoa(`${config.stt.authId}:${config.stt.authToken}`);

    let ws: DuplexSocket;
    try {
      ws = await this.openSocket(this.url(), { Authorization: auth }, HANDSHAKE_TIMEOUT_MS);
    } catch (err) {
      if (gen !== this.generation || this.closedByUs) return;
      if (err instanceof UpgradeRefusedError) {
        this.log.error({ stage: 'stt', event: 'upgrade_refused', status: err.status, body: err.body.slice(0, 300), language: this.language }, 'STT upgrade refused');
        if (err.status === 400 && this.language === 'multi' && !this.connectedOnce) {
          this.log.warn({ stage: 'stt' }, 'language=multi refused, falling back to language=ml');
          this.language = 'ml';
          void this.doConnect();
          return;
        }
        if (err.status === 401 || err.status === 403 || err.status === 400) {
          this.fail(new Error(`STT refused connection (${err.status}): ${err.body.slice(0, 200)}`));
          return;
        }
        this.scheduleReconnect(`upgrade ${err.status}`);
      } else {
        this.log.warn({ stage: 'stt', event: 'connect_error', err: (err as Error).message }, 'STT connect failed');
        this.scheduleReconnect('connect error');
      }
      return;
    }

    if (gen !== this.generation || this.closedByUs) {
      ws.close(1000, 'superseded');
      return;
    }
    this.ws = ws;
    this.connectedOnce = true;
    this.reconnects = 0; // budget is per outage, not per call
    this.log.info(
      { stage: 'stt', event: 'connected', ms: Math.round(performance.now() - started), language: this.language, model: config.stt.model },
      'STT stream connected',
    );

    ws.onText((text) => {
      if (gen !== this.generation) return;
      let msg: SttMessage;
      try {
        msg = JSON.parse(text) as SttMessage;
      } catch {
        return;
      }
      this.handleMessage(msg);
    });
    ws.onError((err) => {
      if (this.closedByUs || gen !== this.generation) return; // teardown noise after we closed it
      this.log.warn({ stage: 'stt', event: 'socket_error', err: err.message }, 'STT socket error');
    });
    ws.onClose((code, reason) => {
      if (gen !== this.generation) return; // superseded by a reconnect
      this.stopKeepAlive();
      this.log.info({ stage: 'stt', event: 'closed', code, reason: String(reason).slice(0, 200) }, 'STT stream closed');
      if (this.closedByUs) {
        this.emit('closed');
        return;
      }
      this.scheduleReconnect(`close ${code}`);
    });

    // Flush audio that arrived while connecting so the first words are not lost.
    for (const f of this.pending) this.sendFrame(f);
    this.pending = [];
    this.startKeepAlive();
  }

  private handleMessage(msg: SttMessage): void {
    switch (msg.type) {
      case 'Results': {
        const alt = msg.channel?.alternatives?.[0];
        const text = (alt?.transcript ?? '').trim();
        this.emit('transcript', {
          text,
          isFinal: !!msg.is_final,
          speechFinal: !!msg.speech_final,
          confidence: alt?.confidence,
        });
        break;
      }
      case 'SpeechStarted':
        this.emit('speechStarted');
        break;
      case 'SpeechStopped':
        this.emit('speechStopped');
        break;
      case 'UtteranceEnd':
        this.emit('utteranceEnd');
        break;
      case 'error':
        this.log.error({ stage: 'stt', event: 'server_error', code: msg.code, number: msg.number, message: msg.message }, 'STT server error');
        break;
      default:
        break;
    }
  }

  /** Forward one raw μ-law frame from Plivo. */
  sendAudio(frame: Uint8Array): void {
    if (this.closedByUs) return;
    if (this.ws?.isOpen) {
      this.sendFrame(frame);
    } else {
      this.pending.push(frame);
      if (this.pending.length > MAX_PENDING_FRAMES) this.pending.shift();
    }
  }

  private sendFrame(frame: Uint8Array): void {
    this.ws?.send(frame);
    this.lastSendAt = Date.now();
    this.framesSent++;
  }

  /** Ask the STT to close the current phrase now. */
  finalize(): void {
    if (this.ws?.isOpen) this.ws.send(JSON.stringify({ type: 'Finalize' }));
  }

  /**
   * Plivo streams media continuously (silence included), so audio normally keeps the STT alive.
   * KeepAlive covers gaps (e.g. network hiccups) so the STT doesn't close after ~10 s idle.
   */
  private startKeepAlive(): void {
    this.stopKeepAlive();
    this.keepAliveTimer = setInterval(() => {
      if (this.ws?.isOpen && Date.now() - this.lastSendAt > KEEPALIVE_INTERVAL_MS) {
        this.ws.send(JSON.stringify({ type: 'KeepAlive' }));
        this.lastSendAt = Date.now();
      }
    }, KEEPALIVE_INTERVAL_MS);
  }

  private stopKeepAlive(): void {
    if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
    this.keepAliveTimer = undefined;
  }

  private scheduleReconnect(why: string): void {
    if (this.closedByUs) return;
    if (this.reconnects >= MAX_RECONNECTS) {
      this.fail(new Error(`STT disconnected (${why}) and ${MAX_RECONNECTS} reconnects failed`));
      return;
    }
    const delay = 250 * 2 ** this.reconnects++;
    this.log.warn({ stage: 'stt', event: 'reconnecting', why, attempt: this.reconnects, delayMs: delay }, 'STT reconnecting');
    const t: Timer = setTimeout(() => !this.closedByUs && this.connect(), delay);
    void t;
  }

  private fail(err: Error): void {
    if (this.closedByUs) return;
    this.closedByUs = true;
    this.stopKeepAlive();
    this.emit('error', err);
  }

  /** Graceful close: CloseStream makes the server flush the last final, then it closes with 1000. */
  close(): void {
    if (this.closedByUs) return;
    this.closedByUs = true;
    this.stopKeepAlive();
    this.pending = [];
    const ws = this.ws;
    if (!ws) return;
    if (ws.isOpen) {
      try {
        ws.send(JSON.stringify({ type: 'CloseStream' }));
      } catch {
        /* ignore */
      }
      setTimeout(() => ws.close(1000, 'done'), 1500);
    } else {
      ws.close(1000, 'done');
    }
  }
}

interface SttMessage {
  type: 'Results' | 'SpeechStarted' | 'SpeechStopped' | 'UtteranceEnd' | 'Metadata' | 'error' | string;
  is_final?: boolean;
  speech_final?: boolean;
  from_finalize?: boolean;
  channel?: { alternatives?: { transcript?: string; confidence?: number }[] };
  code?: string;
  number?: number;
  message?: string;
}
