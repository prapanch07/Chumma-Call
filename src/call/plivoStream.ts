/**
 * Wrapper around the Plivo bidirectional audio-stream WebSocket for one call.
 *
 * Inbound (Plivo -> us), per the protocol reference:
 *   start  { start: { callId, streamId, tracks, mediaFormat: { encoding, sampleRate } }, extra_headers }
 *   media  { media: { track: "inbound", payload: <base64 μ-law, ~20 ms = 160 bytes>, chunk, timestamp } }
 *   playedStream { name }   — a checkpoint we sent has been reached in playback
 *   clearedAudio            — our clearAudio was applied
 *   dtmf
 * Outbound (us -> Plivo):
 *   playAudio  { media: { contentType: "audio/x-mulaw", sampleRate: 8000, payload } }
 *   checkpoint { streamId, name }
 *   clearAudio { streamId }
 *
 * Plivo keeps its own playback queue (~60 s), so we push audio as fast as TTS produces it and use
 * checkpoints to learn when it has actually been heard. Interrupting = clearAudio.
 */
import { EventEmitter } from 'node:events';
import type { DuplexSocket } from '../platform/socket.js';
import type { Logger } from '../logger.js';

/** 8000 samples/s × 1 byte/sample (μ-law) */
export const ULAW_BYTES_PER_MS = 8;
/** Max raw bytes per playAudio message: 4000 B = 500 ms ≈ 5.3 KB base64, well under Plivo's 16 KB guidance. */
const MAX_PLAY_CHUNK = 4000;

export interface PlivoStreamEvents {
  start: [{ streamId: string; callId: string; encoding: string; sampleRate: number; extraHeaders: string }];
  audio: [Buffer];
  played: [string];
  cleared: [];
  dtmf: [string];
  closed: [number];
}

export class PlivoStream extends EventEmitter<PlivoStreamEvents> {
  streamId?: string;
  private isOpen = true;
  inboundFrames = 0;
  inboundBytes = 0;
  outboundBytes = 0;

  constructor(
    private readonly ws: DuplexSocket,
    private readonly log: Logger,
  ) {
    super();
    ws.onText((text) => {
      // Plivo sends JSON text frames only
      let msg: PlivoInbound;
      try {
        msg = JSON.parse(text) as PlivoInbound;
      } catch {
        this.log.warn({ stage: 'plivo_ws' }, 'Non-JSON message from Plivo ignored');
        return;
      }
      this.handle(msg);
    });
    ws.onClose((code) => {
      this.isOpen = false;
      this.emit('closed', code);
    });
    ws.onError((err) => {
      if (!this.isOpen) return; // teardown noise after the stream already closed
      this.log.warn({ stage: 'plivo_ws', err: err.message }, 'Plivo WebSocket error');
    });
  }

  private handle(msg: PlivoInbound): void {
    switch (msg.event) {
      case 'start': {
        const s = msg.start;
        this.streamId = s?.streamId ?? msg.streamId;
        this.emit('start', {
          streamId: this.streamId ?? '',
          callId: s?.callId ?? '',
          encoding: s?.mediaFormat?.encoding ?? '',
          sampleRate: Number(s?.mediaFormat?.sampleRate ?? 0),
          extraHeaders: msg.extra_headers ?? '',
        });
        break;
      }
      case 'media': {
        // Only the callee's audio; with bidirectional streams Plivo sends the inbound track only.
        if (msg.media?.track && msg.media.track !== 'inbound') return;
        if (!msg.streamId && !this.streamId) return;
        if (!this.streamId && msg.streamId) this.streamId = msg.streamId;
        const payload = msg.media?.payload;
        if (!payload) return;
        const buf = Buffer.from(payload, 'base64');
        this.inboundFrames++;
        this.inboundBytes += buf.length;
        this.emit('audio', buf);
        break;
      }
      case 'playedStream':
        if (msg.name) this.emit('played', msg.name);
        break;
      case 'clearedAudio':
        this.emit('cleared');
        break;
      case 'dtmf':
        if (msg.dtmf?.digit) this.emit('dtmf', msg.dtmf.digit);
        break;
      default:
        this.log.debug({ stage: 'plivo_ws', event: msg.event }, 'Unhandled Plivo stream event');
    }
  }

  get open(): boolean {
    return this.isOpen && this.ws.isOpen;
  }

  private send(obj: unknown): boolean {
    if (!this.open) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  }

  /**
   * Queue μ-law audio for playback. μ-law has 1 byte per sample, so splitting at any byte offset
   * is safe (no half-samples, unlike 16-bit PCM).
   */
  playAudio(ulaw: Buffer): boolean {
    for (let off = 0; off < ulaw.length; off += MAX_PLAY_CHUNK) {
      const part = ulaw.subarray(off, off + MAX_PLAY_CHUNK);
      const ok = this.send({
        event: 'playAudio',
        media: { contentType: 'audio/x-mulaw', sampleRate: 8000, payload: part.toString('base64') },
      });
      if (!ok) return false;
      this.outboundBytes += part.length;
    }
    return true;
  }

  /** Plivo replies with playedStream{name} once everything queued before this point has played. */
  checkpoint(name: string): boolean {
    if (!this.streamId) return false;
    return this.send({ event: 'checkpoint', streamId: this.streamId, name });
  }

  /** Drop everything still queued for playback (caller barge-in). */
  clearAudio(): boolean {
    if (!this.streamId) return false;
    return this.send({ event: 'clearAudio', streamId: this.streamId });
  }

  close(code = 1000, reason = 'session ended'): void {
    this.ws.close(code, reason);
    this.isOpen = false;
  }
}

interface PlivoInbound {
  event: string;
  sequenceNumber?: number;
  streamId?: string;
  extra_headers?: string;
  start?: {
    callId?: string;
    streamId?: string;
    accountId?: string;
    tracks?: string[];
    mediaFormat?: { encoding?: string; sampleRate?: number | string };
  };
  media?: { track?: string; timestamp?: string; chunk?: number; payload?: string };
  dtmf?: { digit?: string };
  name?: string;
}
