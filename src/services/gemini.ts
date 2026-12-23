/**
 * Gemini integration (Gemini Developer API, `@google/genai` SDK).
 *
 * Docs (checked 2026-12-21): https://aistudio.google.com/docs/models, /docs/thinking, /docs/api-errors,
 * SDK typings of @google/genai 3.12.0 (`generateContentStream`, `config.systemInstruction`,
 * `config.thinkingConfig.thinkingLevel`, `config.abortSignal`, `ApiError.status`).
 *
 * The reply is streamed and cut into sentences so text-to-speech can start on the first sentence
 * while Gemini is still writing the rest.
 */
import { ApiError, GoogleGenAI, HarmBlockThreshold, HarmCategory, ThinkingLevel, type Content, type SafetySetting } from '@google/genai';
import { config } from '../config.js';
import { anySignal } from '../util/signals.js';

let client: GoogleGenAI | undefined;
const ai = (): GoogleGenAI => (client ??= new GoogleGenAI({ apiKey: config.gemini.apiKey }));

export type ChatMessage = { role: 'user' | 'model'; text: string };

export class GeminiError extends Error {
  constructor(
    message: string,
    readonly kind: 'rate_limited' | 'unavailable' | 'auth' | 'timeout' | 'bad_request' | 'empty' | 'unknown',
    readonly status?: number,
  ) {
    super(message);
    this.name = 'GeminiError';
  }
}

function toGeminiError(err: unknown): GeminiError {
  if (err instanceof GeminiError) return err;
  if (err instanceof ApiError) {
    const s = err.status;
    const kind =
      s === 429 ? 'rate_limited' : s === 401 || s === 403 ? 'auth' : s === 400 || s === 404 ? 'bad_request' : s >= 500 ? 'unavailable' : 'unknown';
    return new GeminiError(err.message, kind, s);
  }
  const e = err as Error;
  if (e?.name === 'AbortError' || e?.name === 'TimeoutError') return new GeminiError('Gemini request timed out/aborted', 'timeout');
  return new GeminiError(e?.message ?? String(err), 'unknown');
}

/**
 * CHARACTER_PROFANITY=full: every adjustable Gemini safety category is set to BLOCK_NONE so the
 * film-level swearing isn't cut off mid-call. (Google's non-configurable filters still apply and
 * show up as finishReason=PROHIBITED_CONTENT in the logs.)
 */
const safetySettings = (): SafetySetting[] | undefined =>
  config.character.profanity === 'full'
    ? [
        HarmCategory.HARM_CATEGORY_HARASSMENT,
        HarmCategory.HARM_CATEGORY_HATE_SPEECH,
        HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT,
        HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
      ].map((category) => ({ category, threshold: HarmBlockThreshold.BLOCK_NONE }))
    : undefined;

function thinkingLevel(): ThinkingLevel | undefined {
  const v = config.gemini.thinkingLevel.toUpperCase();
  return (Object.values(ThinkingLevel) as string[]).includes(v) ? (v as ThinkingLevel) : undefined;
}

/**
 * Sentence boundary: ., ?, ! (and the Devanagari danda some models emit) followed by whitespace,
 * or a newline. Malayalam uses Latin punctuation, so this works for Malayalam script too.
 * An ellipsis ("...", "…") is NOT a boundary: the prompt uses it as a spoken pause mid-sentence.
 * We also cut on a comma once a clause is long, to get audio started sooner on run-on sentences.
 */
const SENTENCE_END = /(?:[?!।]+|(?<!\.)\.(?!\.))["')\]]*\s+|\n+/g;
/** Don't send tiny fragments ("ആ!") to TTS on their own: they cost a request and sound choppy. */
const MIN_SENTENCE_CHARS = 12;
/**
 * The FIRST piece of a reply may be shorter and may end at a comma: the prompt asks for a quick
 * 2–4 word reaction ("എടാ മോനേ,") so the voice can start while the rest is still generating.
 */
const FIRST_PIECE_END = /(?:[,?!।]+|(?<!\.)\.(?!\.))["')\]]*\s+|\n+/g;
const MIN_FIRST_PIECE_CHARS = 6;
const LONG_CLAUSE_CHARS = 90;

function cleanForSpeech(s: string): string {
  return s
    .replace(/[*_#`~>|]/g, '') // markdown residue
    .replace(/\[[^\]]*\]|\([^)]*laugh[^)]*\)/gi, '') // stage directions
    .replace(/\p{Extended_Pictographic}/gu, '') // emojis
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Incremental sentence splitter for streamed LLM text. Push token chunks in, get complete,
 * speech-ready sentences out; `flush()` returns the remainder at the end of the stream.
 */
export class SentenceSplitter {
  private buf = '';
  private emitted = 0;

  push(chunk: string): string[] {
    this.buf += chunk;
    const out: string[] = [];
    for (;;) {
      let cut = -1;
      const first = this.emitted === 0;
      const re = first ? FIRST_PIECE_END : SENTENCE_END;
      const min = first ? MIN_FIRST_PIECE_CHARS : MIN_SENTENCE_CHARS;
      re.lastIndex = 0;
      for (let m = re.exec(this.buf); m; m = re.exec(this.buf)) {
        const end = m.index + m[0].length;
        if (cleanForSpeech(this.buf.slice(0, end)).length >= min) {
          cut = end;
          break;
        }
      }
      if (cut < 0 && this.buf.length > LONG_CLAUSE_CHARS) {
        const comma = this.buf.lastIndexOf(', ');
        if (comma > 30) cut = comma + 2;
      }
      if (cut < 0) break;
      const sentence = cleanForSpeech(this.buf.slice(0, cut));
      this.buf = this.buf.slice(cut);
      if (sentence) {
        out.push(sentence);
        this.emitted++;
      }
    }
    return out;
  }

  flush(): string | undefined {
    const rest = cleanForSpeech(this.buf);
    this.buf = '';
    return rest || undefined;
  }
}

export interface ReplyStreamStats {
  /** ms from request to first streamed token */
  firstTokenMs?: number;
  totalMs?: number;
  chars: number;
  /** True when a second (hedged) request was fired because the first was slow to start. */
  hedged?: boolean;
}

type Chunk = { text?: string; candidates?: { finishReason?: string }[] };
interface StartedStream {
  it: AsyncIterator<Chunk>;
  /** First chunk that carried text (undefined if the stream ended without any). */
  first?: Chunk;
  finishReason?: string;
  ac: AbortController;
}

/** Open one streaming request and wait for its first text chunk. */
async function startStream(contents: Content[], systemPrompt: string, signal: AbortSignal, ac: AbortController): Promise<StartedStream> {
  const level = thinkingLevel();
  const stream = await ai().models.generateContentStream({
    model: config.gemini.model,
    contents,
    config: {
      systemInstruction: systemPrompt,
      temperature: config.gemini.temperature,
      maxOutputTokens: config.gemini.maxOutputTokens,
      ...(level ? { thinkingConfig: { thinkingLevel: level } } : {}),
      ...(safetySettings() ? { safetySettings: safetySettings() } : {}),
      abortSignal: anySignal([signal, ac.signal]),
    },
  });
  const it = (stream as AsyncIterable<Chunk>)[Symbol.asyncIterator]();
  let finishReason: string | undefined;
  for (;;) {
    const r = await it.next();
    if (r.done) return { it, finishReason, ac };
    finishReason = r.value.candidates?.[0]?.finishReason ?? finishReason;
    if (r.value.text) return { it, first: r.value, finishReason, ac };
  }
}

type Settled = { ok: true; v: StartedStream } | { ok: false; e: unknown };
const settle = (p: Promise<StartedStream>): Promise<Settled> => p.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e }));

/**
 * Hedged start: Gemini occasionally takes 3–4 s to begin a reply while it usually takes < 1 s.
 * If the first request hasn't produced text after GEMINI_HEDGE_MS, a second identical request is
 * fired and whichever produces text first wins; the other is aborted. This trims the slow tail
 * without doubling cost on normal turns.
 */
async function startHedged(contents: Content[], systemPrompt: string, signal: AbortSignal, stats: ReplyStreamStats): Promise<StartedStream> {
  const acA = new AbortController();
  const pA = settle(startStream(contents, systemPrompt, signal, acA));
  const hedgeMs = config.gemini.hedgeAfterMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hedge = hedgeMs > 0 ? new Promise<'hedge'>((r) => (timer = setTimeout(() => r('hedge'), hedgeMs))) : new Promise<never>(() => {});

  const firstRace = await Promise.race([pA, hedge]);
  clearTimeout(timer);
  if (firstRace !== 'hedge') {
    if (firstRace.ok) return firstRace.v;
    throw firstRace.e;
  }

  stats.hedged = true;
  const acB = new AbortController();
  const pB = settle(startStream(contents, systemPrompt, signal, acB));
  // First success wins; if one fails, wait for the other.
  const a = pA.then((r) => ({ ...r, who: 'A' as const }));
  const b = pB.then((r) => ({ ...r, who: 'B' as const }));
  const first = await Promise.race([a, b]);
  const winner = first.ok ? first : await (first.who === 'A' ? b : a);
  if (!winner.ok) throw winner.e;
  // Abort the loser (now, or whenever it finishes starting).
  (winner.who === 'A' ? acB : acA).abort();
  return winner.v;
}

/**
 * Stream a reply and yield speakable sentences as soon as each is complete.
 * Aborting `signal` stops consuming the stream (barge-in). Retries once on 429/503/timeout if
 * nothing has been yielded yet, since a retry after partial speech would repeat words.
 */
export async function* streamReplySentences(
  systemPrompt: string,
  history: ChatMessage[],
  signal: AbortSignal,
  stats: ReplyStreamStats,
): AsyncGenerator<string> {
  const contents: Content[] = history.map((m) => ({ role: m.role, parts: [{ text: m.text }] }));
  const started = performance.now();
  let yieldedAny = false;

  for (let attempt = 0; attempt < 2; attempt++) {
    // Overall guard on time-to-first-token (covers both hedged requests).
    const firstTokenTimer = new AbortController();
    const timeout = setTimeout(() => firstTokenTimer.abort(), config.gemini.firstTokenTimeoutMs);
    const guarded = anySignal([signal, firstTokenTimer.signal]);
    const splitter = new SentenceSplitter();
    let ac: AbortController | undefined;
    try {
      const st = await startHedged(contents, systemPrompt, guarded, stats);
      ac = st.ac;
      clearTimeout(timeout);
      let finishReason = st.finishReason;
      const handle = function* (chunk: Chunk): Generator<string> {
        const t = chunk.text;
        if (!t) return;
        if (stats.firstTokenMs === undefined) stats.firstTokenMs = Math.round(performance.now() - started);
        stats.chars += t.length;
        for (const sentence of splitter.push(t)) {
          yieldedAny = true;
          yield sentence;
        }
      };
      if (st.first) yield* handle(st.first);
      for (;;) {
        if (signal.aborted) return;
        const r = await st.it.next();
        if (r.done) break;
        finishReason = r.value.candidates?.[0]?.finishReason ?? finishReason;
        yield* handle(r.value);
      }
      const rest = splitter.flush();
      if (rest) {
        yieldedAny = true;
        yield rest;
      }
      stats.totalMs = Math.round(performance.now() - started);
      if (!yieldedAny) throw new GeminiError(`Gemini returned an empty reply (finishReason=${finishReason ?? 'none'})`, 'empty');
      return;
    } catch (err) {
      clearTimeout(timeout);
      ac?.abort();
      if (signal.aborted) return; // barge-in, not an error
      const ge =
        firstTokenTimer.signal.aborted && stats.firstTokenMs === undefined
          ? new GeminiError(`No token from Gemini within ${config.gemini.firstTokenTimeoutMs} ms`, 'timeout')
          : toGeminiError(err);
      const retryable = ge.kind === 'rate_limited' || ge.kind === 'unavailable' || ge.kind === 'timeout';
      if (attempt === 0 && retryable && !yieldedAny) {
        await new Promise((r) => setTimeout(r, 250));
        stats.firstTokenMs = undefined;
        continue;
      }
      throw ge;
    }
  }
}

/** Non-streaming one-shot used by the self-check script. */
export async function quickGenerate(prompt: string): Promise<string> {
  const level = thinkingLevel();
  const res = await ai().models.generateContent({
    model: config.gemini.model,
    contents: prompt,
    config: { maxOutputTokens: 100, ...(level ? { thinkingConfig: { thinkingLevel: level } } : {}) },
  });
  return res.text ?? '';
}
