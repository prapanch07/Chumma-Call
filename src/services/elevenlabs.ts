/**
 * ElevenLabs streaming text-to-speech.
 *
 * Docs (checked 2026-12-21): https://elevenlabs.io/docs/api-reference/text-to-speech/stream,
 * https://elevenlabs.io/docs/models, https://elevenlabs.io/docs/eleven-api/resources/errors
 *
 *  POST {base}/v1/text-to-speech/{voice_id}/stream?output_format=ulaw_8000
 *  Header: xi-api-key
 *
 * `ulaw_8000` is exactly what our Plivo stream plays (audio/x-mulaw, 8 kHz, mono), so the bytes go
 * to the phone without any transcoding. μ-law is one byte per sample, which means any byte
 * boundary is also a sample boundary: chunks can be split anywhere without corrupting audio.
 *
 * Model: Malayalam is NOT supported by eleven_flash_v2_5 / eleven_turbo_v2_5 / eleven_multilingual_v2.
 * The default `eleven_v4_turbo` supports Malayalam with the lowest documented latency.
 */
import { config } from '../config.js';
import { anySignal } from '../util/signals.js';

export class TtsError extends Error {
  constructor(
    message: string,
    readonly kind: 'auth' | 'quota' | 'rate_limited' | 'voice_not_found' | 'bad_request' | 'unavailable' | 'timeout' | 'unknown',
    readonly status?: number,
  ) {
    super(message);
    this.name = 'TtsError';
  }
}

function classify(status: number, code: string): TtsError['kind'] {
  if (status === 401) return 'auth';
  if (status === 402 || /quota|credit/i.test(code)) return 'quota';
  if (status === 429) return 'rate_limited';
  if (status === 404 || /voice_not_found/.test(code)) return 'voice_not_found';
  if (status === 400 || status === 422) return 'bad_request';
  if (status >= 500) return 'unavailable';
  return 'unknown';
}

export interface TtsStats {
  /** ms from request to first audio byte */
  firstByteMs?: number;
  totalMs?: number;
  bytes: number;
}

/**
 * Stream μ-law 8 kHz audio for `text`. Yields Buffers as they arrive from the network.
 * `previousText` gives the model prosodic context so consecutive sentences sound continuous.
 */
export async function* streamTts(
  text: string,
  signal: AbortSignal,
  stats: TtsStats,
  previousText?: string,
): AsyncGenerator<Buffer> {
  const { apiBase, voiceId, apiKey, modelId, languageCode } = config.elevenlabs;
  const url = `${apiBase}/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=ulaw_8000`;
  const body: Record<string, unknown> = {
    text,
    model_id: modelId,
    voice_settings: {
      stability: config.elevenlabs.stability,
      similarity_boost: config.elevenlabs.similarityBoost,
      speed: config.elevenlabs.speed,
      // style>0 and speaker boost add latency, so keep them off for phone use.
      style: 0,
      use_speaker_boost: false,
    },
  };
  if (languageCode) body.language_code = languageCode;
  if (previousText) body.previous_text = previousText;

  const started = performance.now();
  // The timeout only guards time-to-first-byte; a long sentence may legitimately stream for longer.
  const ttfb = new AbortController();
  const ttfbTimer = setTimeout(() => ttfb.abort(), config.elevenlabs.requestTimeoutMs);
  const combined = anySignal([signal, ttfb.signal]);

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json', Accept: 'audio/basic' },
      body: JSON.stringify(body),
      signal: combined,
    });
  } catch (err) {
    clearTimeout(ttfbTimer);
    if (signal.aborted) return;
    if (ttfb.signal.aborted) throw new TtsError('ElevenLabs did not respond in time', 'timeout');
    throw new TtsError(`ElevenLabs network error: ${(err as Error).message}`, 'unavailable');
  }

  if (!res.ok || !res.body) {
    clearTimeout(ttfbTimer);
    const raw = await res.text().catch(() => '');
    let code = '';
    let message = raw.slice(0, 300);
    try {
      const j = JSON.parse(raw) as { detail?: { code?: string; status?: string; message?: string } | unknown[] };
      if (j.detail && !Array.isArray(j.detail)) {
        code = j.detail.code ?? j.detail.status ?? '';
        message = j.detail.message ?? message;
      }
    } catch {
      /* non-JSON body */
    }
    throw new TtsError(`ElevenLabs ${res.status} ${code}: ${message}`, classify(res.status, code), res.status);
  }

  let first = true;
  try {
    for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
      if (signal.aborted) return;
      let buf = Buffer.from(part);
      if (first) {
        first = false;
        clearTimeout(ttfbTimer);
        stats.firstByteMs = Math.round(performance.now() - started);
        // Defensive: if a WAV container ever comes back, drop the 44-byte RIFF header so the
        // header bytes are not played as a click.
        if (buf.length >= 44 && buf.subarray(0, 4).toString('ascii') === 'RIFF') buf = buf.subarray(44);
      }
      stats.bytes += buf.length;
      if (buf.length) yield buf;
    }
  } catch (err) {
    if (signal.aborted) return;
    throw new TtsError(`ElevenLabs stream interrupted: ${(err as Error).message}`, 'unavailable');
  } finally {
    clearTimeout(ttfbTimer);
  }
  stats.totalMs = Math.round(performance.now() - started);
}
