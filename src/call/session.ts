/**
 * One phone call = one CallSession. All per-call state lives here (conversation history, STT
 * stream, playback state, timers), so a failure in one call never touches another.
 *
 * Turn-taking state machine
 * -------------------------
 *   LISTENING ──(end of caller utterance)──> RESPONDING ──(all audio queued)──> PLAYING ──(checkpoint played)──> LISTENING
 *        ^                                        │                                 │
 *        └────────────── barge-in: abort LLM/TTS, clearAudio, keep only what was heard ┘
 *
 * End-of-utterance: Plivo STT emits final segments (`is_final`) and marks a pause with
 * `speech_final` (≤192 ms of silence). That is too eager for conversational Malayalam, where
 * people pause mid-thought, so after `speech_final` we wait TURN_END_GRACE_MS more and cancel if
 * the caller resumes (SpeechStarted / new words). `UtteranceEnd` (≥1000 ms after the last word)
 * ends the turn immediately. Only complete, accumulated final text is sent to Gemini — never
 * interim fragments.
 */
import { config } from '../config.js';
import { buildCallPersona, type Character } from '../character.js';
import type { CallScenario } from '../util/scenario.js';
import type { Logger } from '../logger.js';
import { streamReplySentences, GeminiError, type ChatMessage, type ReplyStreamStats } from '../services/gemini.js';
import { streamTts, TtsError, type TtsStats } from '../services/elevenlabs.js';
import { SttStream, type SttTranscript } from '../services/stt.js';
import { hangupCall } from '../services/plivo.js';
import { AsyncQueue } from '../util/asyncQueue.js';
import { anySignal, type Timer } from '../util/signals.js';
import type { SocketOpener } from '../platform/socket.js';
import { PlivoStream, ULAW_BYTES_PER_MS } from './plivoStream.js';

type Phase = 'awaiting_stream' | 'active' | 'ending' | 'ended';

interface TurnMetrics {
  turn: number;
  kind: 'reply' | 'scripted';
  /** caller stopped speaking (STT SpeechStopped) → we declared end of turn */
  endOfTurnDetectMs?: number;
  /** end of turn → first Gemini token */
  llmFirstTokenMs?: number;
  /** end of turn → first complete sentence ready for TTS */
  llmFirstSentenceMs?: number;
  llmTotalMs?: number;
  /** ElevenLabs request → first audio byte, first sentence */
  ttsFirstByteMs?: number;
  /** end of turn → first audio bytes sent to Plivo (our processing latency) */
  responseLatencyMs?: number;
  /** caller stopped speaking → first audio sent (≈ voice-to-voice, minus network/jitter buffer) */
  voiceToVoiceMs?: number;
  /** first audio sent → Plivo confirmed playback finished */
  playbackMs?: number;
  audioMs?: number;
  sentences: number;
  interrupted?: boolean;
}

interface Turn {
  id: number;
  kind: 'reply' | 'scripted';
  abort: AbortController;
  /** Sentences queued for playback, with the cumulative byte offset where each ends. */
  sentences: { text: string; endByte: number }[];
  bytesSent: number;
  firstAudioAt?: number;
  checkpoint?: string;
  metrics: TurnMetrics;
  /** Exact history text recorded for this reply, so an interruption can trim it. */
  recordedReply?: string;
  /** Resolve-on-played hook for scripted lines that must finish before we act (goodbye → hangup). */
  onPlayed?: () => void;
  /** False for the greeting: the callee's "hello" on pickup must not cancel it (audit fix #1). */
  interruptible: boolean;
}

export class CallSession {
  phase: Phase = 'awaiting_stream';
  readonly createdAt = Date.now();
  private plivo?: PlivoStream;
  private stt?: SttStream;
  private history: ChatMessage[] = [];

  // Caller-side state for the utterance in progress.
  private userFinals: string[] = [];
  private interim = '';
  private speechStoppedAt?: number;
  private turnEndTimer?: Timer;

  // Our side.
  private turnSeq = 0;
  private current?: Turn;
  /** A turn whose audio is queued/playing at Plivo, awaiting its checkpoint. */
  private playing?: Turn;

  private idleTimer?: Timer;
  private nudged = false;
  /** Last time the caller made any sound the STT recognised; the idle timer defers to it. */
  private lastSpeechAt = 0;
  private readonly metrics: TurnMetrics[] = [];

  constructor(
    readonly callUuid: string,
    readonly character: Character,
    readonly log: Logger,
    readonly meta: { from?: string; to?: string; requestUuid?: string },
    /** How to open outbound WebSockets (Workers fetch-upgrade in production). */
    private readonly openSocket: SocketOpener,
    /** Dashboard details for this call: target name, the character's name, reason for calling. */
    scenario: CallScenario = {},
  ) {
    const persona = buildCallPersona(character, scenario);
    this.systemPrompt = persona.systemPrompt;
    this.openingLine = persona.openingLine;
  }

  private readonly systemPrompt: string;
  private readonly openingLine: string;

  // ------------------------------------------------------------------------------------------
  // Wiring
  // ------------------------------------------------------------------------------------------

  attachStream(plivo: PlivoStream): void {
    if (this.plivo) {
      // Plivo reconnected the stream (or a duplicate connection): the newest socket wins.
      this.log.warn({ stage: 'plivo_ws' }, 'Replacing existing media stream for this call');
      this.plivo.removeAllListeners();
      this.plivo.close(1000, 'replaced');
    }
    this.plivo = plivo;

    plivo.on('start', (s) => {
      this.log.info(
        { stage: 'plivo_ws', event: 'stream_start', streamId: s.streamId, encoding: s.encoding, sampleRate: s.sampleRate, extraHeaders: s.extraHeaders },
        'Media stream started',
      );
      // Verify the negotiated format before touching any audio: everything downstream assumes
      // raw μ-law @ 8 kHz (STT input format and ElevenLabs ulaw_8000 output both depend on it).
      if (!/mulaw|ulaw/i.test(s.encoding) || s.sampleRate !== 8000) {
        this.log.error({ stage: 'plivo_ws', encoding: s.encoding, sampleRate: s.sampleRate }, 'Unsupported stream audio format');
        void this.end('unsupported_audio_format', true);
        return;
      }
      if (s.callId && s.callId !== this.callUuid) {
        this.log.warn({ stage: 'plivo_ws', streamCallId: s.callId }, 'Stream callId differs from URL session id');
      }
      this.onStreamStarted();
    });

    let firstFrameLogged = false;
    plivo.on('audio', (frame) => {
      if (!firstFrameLogged) {
        firstFrameLogged = true;
        this.log.info({ stage: 'plivo_ws', event: 'first_media', bytes: frame.length, approxMs: frame.length / ULAW_BYTES_PER_MS }, 'Receiving caller audio');
      }
      this.stt?.sendAudio(frame);
    });

    plivo.on('played', (name) => this.onCheckpointPlayed(name));
    plivo.on('cleared', () => this.log.debug({ stage: 'playback', event: 'cleared_ack' }, 'Plivo cleared queued audio'));
    plivo.on('dtmf', (d) => this.log.info({ stage: 'plivo_ws', event: 'dtmf', digit: d }, 'DTMF received'));
    plivo.on('closed', (code) => {
      if (this.plivo !== plivo) return;
      this.log.info({ stage: 'plivo_ws', event: 'closed', code, inboundFrames: plivo.inboundFrames, outboundBytes: plivo.outboundBytes }, 'Media stream closed');
      void this.end('stream_closed', false);
    });
  }

  private onStreamStarted(): void {
    if (this.phase !== 'awaiting_stream') return;
    this.phase = 'active';

    const stt = new SttStream(this.log, this.openSocket);
    this.stt = stt;
    stt.on('transcript', (t) => this.onTranscript(t));
    stt.on('speechStarted', () => this.onSpeechStarted());
    stt.on('speechStopped', () => (this.speechStoppedAt = performance.now()));
    stt.on('utteranceEnd', () => this.onUtteranceEnd());
    stt.on('error', (err) => {
      this.log.error({ stage: 'stt', err: err.message }, 'Speech-to-text unavailable; ending call');
      void this.speakScripted(this.character.goodbye).then(() => this.end('stt_failed', true));
    });
    stt.connect();

    // Seed history so Gemini knows it already greeted (contents must begin with a user turn).
    this.history.push({ role: 'user', text: '(ഫോൺ കോൾ കണക്റ്റ് ആയി)' }, { role: 'model', text: this.openingLine });
    void this.speakScripted(this.openingLine, false, false);
  }

  // ------------------------------------------------------------------------------------------
  // Caller speech → end-of-turn detection
  // ------------------------------------------------------------------------------------------

  private onSpeechStarted(): void {
    this.lastSpeechAt = performance.now();
    // Caller resumed during the grace period: wait for the rest of the sentence.
    if (this.turnEndTimer) {
      clearTimeout(this.turnEndTimer);
      this.turnEndTimer = undefined;
    }
  }

  private onTranscript(t: SttTranscript): void {
    if (this.phase !== 'active') return;
    const meaningful = t.text.replace(/[\s\p{P}]/gu, '').length;

    if (t.text) {
      this.lastSpeechAt = performance.now();
      this.nudged = false;
    }

    // While a non-interruptible line (the greeting) is active, ignore caller speech entirely:
    // it is almost always the "hello?" people say on pickup, and must not start a turn.
    const active = this.current ?? this.playing;
    if (active && !active.interruptible) {
      this.userFinals = [];
      this.interim = '';
      return;
    }

    // Barge-in: real words (not a cough / "ഉം") while we are generating or speaking.
    if (meaningful >= config.conversation.bargeInMinChars && active) {
      this.interrupt(t.text);
    }

    if (!t.isFinal) {
      this.interim = t.text;
      if (t.text && this.turnEndTimer) {
        clearTimeout(this.turnEndTimer);
        this.turnEndTimer = undefined;
      }
      return;
    }

    this.interim = '';
    if (t.text) {
      // A lone closing mark (".", "?", "।") can arrive as its own final: glue it to the previous text.
      if (meaningful === 0 && this.userFinals.length) {
        this.userFinals[this.userFinals.length - 1] += t.text;
      } else if (meaningful > 0) {
        this.userFinals.push(t.text);
        if (config.logConversation) this.log.info({ stage: 'stt', event: 'final', text: t.text, confidence: t.confidence }, 'Transcript segment');
        else this.log.debug({ stage: 'stt', event: 'final', chars: t.text.length, confidence: t.confidence }, 'Transcript segment');
      }
    }

    if (t.speechFinal && this.userFinals.length) {
      if (this.turnEndTimer) clearTimeout(this.turnEndTimer);
      this.turnEndTimer = setTimeout(() => this.finishUserTurn('speech_final'), config.conversation.turnEndGraceMs);
    }
  }

  private onUtteranceEnd(): void {
    if (this.userFinals.length) this.finishUserTurn('utterance_end');
  }

  private finishUserTurn(trigger: string): void {
    if (this.turnEndTimer) clearTimeout(this.turnEndTimer);
    this.turnEndTimer = undefined;
    if (this.phase !== 'active') return;

    const text = this.userFinals.join(' ').replace(/\s+/g, ' ').trim();
    this.userFinals = [];
    const meaningful = text.replace(/[\s\p{P}]/gu, '').length;
    if (!meaningful) {
      this.log.info({ stage: 'stt', event: 'empty_transcription', trigger }, 'Ignoring empty utterance');
      if (!this.current && !this.playing) this.armIdle();
      return;
    }

    // Short backchannel ("ഉം", "ആ") while we're still talking: don't treat it as a new turn.
    if ((this.current || this.playing) && meaningful < config.conversation.bargeInMinChars) {
      this.log.debug({ stage: 'turn', event: 'backchannel_ignored' }, 'Ignoring short backchannel during AI speech');
      return;
    }

    const now = performance.now();
    const endOfTurnDetectMs = this.speechStoppedAt ? Math.round(now - this.speechStoppedAt) : undefined;
    this.log.info(
      { stage: 'turn', event: 'user_turn_end', trigger, chars: text.length, endOfTurnDetectMs, ...(config.logConversation ? { text } : {}) },
      'Caller finished speaking',
    );
    void this.respond(text, now, this.speechStoppedAt);
  }

  // ------------------------------------------------------------------------------------------
  // Responding: Gemini (streamed sentences) → ElevenLabs (streamed μ-law) → Plivo playAudio
  // ------------------------------------------------------------------------------------------

  private newTurn(kind: Turn['kind']): Turn {
    // Never two responses at once: anything still running is cancelled first.
    if (this.current || this.playing) this.interrupt('(superseded)');
    const turn: Turn = {
      id: ++this.turnSeq,
      kind,
      abort: new AbortController(),
      sentences: [],
      bytesSent: 0,
      metrics: { turn: this.turnSeq, kind, sentences: 0 },
      interruptible: true,
    };
    this.current = turn;
    return turn;
  }

  private async respond(userText: string, turnEndAt: number, speechStoppedAt?: number): Promise<void> {
    // Cancel anything in flight first, so a partially-heard reply lands in history before this text.
    const turn = this.newTurn('reply');
    this.addHistory('user', userText);
    const m = turn.metrics;
    if (speechStoppedAt) m.endOfTurnDetectMs = Math.round(turnEndAt - speechStoppedAt);

    const llmStats: ReplyStreamStats = { chars: 0 };
    const sentences = new AsyncQueue<string>();
    const fullReply: string[] = [];
    // Stops Gemini on barge-in (turn.abort) or when TTS fails and the rest can't be spoken (llmAbort).
    const llmAbort = new AbortController();
    const llmSignal = anySignal([turn.abort.signal, llmAbort.signal]);

    // Producer: Gemini tokens → sentences. Runs concurrently with TTS of earlier sentences.
    this.log.info({ stage: 'llm', event: 'request', model: config.gemini.model, historyMessages: this.history.length }, 'Gemini request');
    const producer = (async () => {
      try {
        for await (const s of streamReplySentences(this.systemPrompt, this.history, llmSignal, llmStats)) {
          if (m.llmFirstSentenceMs === undefined) m.llmFirstSentenceMs = Math.round(performance.now() - turnEndAt);
          fullReply.push(s);
          sentences.push(s);
        }
        sentences.end();
      } catch (err) {
        sentences.fail(err);
      }
    })();

    let prev: string | undefined;
    try {
      for await (const sentence of sentences) {
        if (turn.abort.signal.aborted) break;
        await this.speakSentence(turn, sentence, prev, turnEndAt, speechStoppedAt);
        prev = sentence;
      }
      m.llmFirstTokenMs = llmStats.firstTokenMs;
      m.llmTotalMs = llmStats.totalMs;
      this.log.info(
        {
          stage: 'llm',
          event: 'response',
          firstTokenMs: llmStats.firstTokenMs,
          totalMs: llmStats.totalMs,
          hedged: !!llmStats.hedged,
          chars: llmStats.chars,
          sentences: fullReply.length,
          ...(config.logConversation ? { text: fullReply.join(' ') } : {}),
        },
        'Gemini response complete',
      );
    } catch (err) {
      llmAbort.abort();
      if (turn.abort.signal.aborted) return;
      const ge = err instanceof GeminiError ? err : undefined;
      const te = err instanceof TtsError ? err : undefined;
      this.log.error(
        { stage: ge ? 'llm' : te ? 'tts' : 'turn', kind: ge?.kind ?? te?.kind, status: ge?.status ?? te?.status, err: (err as Error).message },
        ge ? 'Gemini failed' : te ? 'ElevenLabs failed' : 'Turn failed',
      );
      // Speak an in-character "say that again" so the caller isn't left in silence (if TTS works).
      if (ge && turn.bytesSent === 0 && !te) {
        const fb = this.character.fallbackReplies[0] ?? '';
        try {
          await this.speakSentence(turn, fb, undefined, turnEndAt, speechStoppedAt);
        } catch (e2) {
          this.log.error({ stage: 'tts', err: (e2 as Error).message }, 'Fallback line could not be spoken');
        }
      }
    } finally {
      await producer;
    }

    if (turn.abort.signal.aborted || this.current !== turn) return;
    // Record what was actually voiced (equals the full reply unless TTS failed part-way).
    const spoken = turn.sentences.map((s) => s.text).join(' ');
    if (spoken) {
      this.addHistory('model', spoken);
      turn.recordedReply = this.history.at(-1)?.text;
    }
    this.finishTurnAudio(turn);
  }

  /**
   * Speak fixed text (greeting, nudge, goodbye). Resolves when it has finished PLAYING:
   * true if it played out, false if it was interrupted or could not be spoken.
   */
  private async speakScripted(text: string, addToHistory = true, interruptible = true): Promise<boolean> {
    if (this.phase !== 'active') return false;
    const turn = this.newTurn('scripted');
    turn.interruptible = interruptible;
    const t0 = performance.now();
    const played = new Promise<void>((resolve) => (turn.onPlayed = resolve));
    try {
      await this.speakSentence(turn, text, undefined, t0);
    } catch (err) {
      this.log.error({ stage: 'tts', err: (err as Error).message, kind: (err as TtsError).kind }, 'Could not speak scripted line');
      if (this.current === turn) {
        this.current = undefined;
        this.armIdle();
      }
      return false;
    }
    if (turn.abort.signal.aborted || this.current !== turn) return false;
    if (addToHistory) this.addHistory('model', text);
    this.finishTurnAudio(turn);
    // Safety net: don't wait forever if the checkpoint ack never comes.
    const audioMs = turn.bytesSent / ULAW_BYTES_PER_MS;
    await Promise.race([played, new Promise((r) => setTimeout(r, audioMs + 3000))]);
    return !turn.abort.signal.aborted;
  }

  private async speakSentence(turn: Turn, text: string, previousText: string | undefined, turnEndAt: number, speechStoppedAt?: number): Promise<void> {
    if (!this.plivo?.open) throw new Error('Media stream not open');
    const stats: TtsStats = { bytes: 0 };
    const isFirst = turn.metrics.sentences === 0;
    turn.metrics.sentences++;

    let attempt = 0;
    for (;;) {
      try {
        for await (const chunk of streamTts(text, turn.abort.signal, stats, previousText)) {
          if (turn.abort.signal.aborted) return;
          if (turn.firstAudioAt === undefined) {
            turn.firstAudioAt = performance.now();
            turn.metrics.responseLatencyMs = Math.round(turn.firstAudioAt - turnEndAt);
            if (speechStoppedAt) turn.metrics.voiceToVoiceMs = Math.round(turn.firstAudioAt - speechStoppedAt);
            this.playing = turn;
            this.log.info(
              { stage: 'playback', event: 'first_audio_sent', turn: turn.id, responseLatencyMs: turn.metrics.responseLatencyMs, voiceToVoiceMs: turn.metrics.voiceToVoiceMs },
              'First audio sent to caller',
            );
          }
          if (!this.plivo?.playAudio(chunk)) throw new Error('Media stream closed during playback');
          turn.bytesSent += chunk.length;
        }
        break;
      } catch (err) {
        // Retry transient TTS failures once, but only if no audio of this sentence went out yet.
        const te = err instanceof TtsError ? err : undefined;
        if (te && stats.bytes === 0 && attempt === 0 && (te.kind === 'rate_limited' || te.kind === 'unavailable' || te.kind === 'timeout')) {
          attempt++;
          this.log.warn({ stage: 'tts', kind: te.kind }, 'ElevenLabs transient error, retrying once');
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }
        throw err;
      }
    }
    if (isFirst) turn.metrics.ttsFirstByteMs = stats.firstByteMs;
    turn.sentences.push({ text, endByte: turn.bytesSent });
    this.log.info(
      { stage: 'tts', event: 'sentence_done', turn: turn.id, firstByteMs: stats.firstByteMs, totalMs: stats.totalMs, bytes: stats.bytes, audioMs: Math.round(stats.bytes / ULAW_BYTES_PER_MS), chars: text.length },
      'TTS sentence streamed',
    );
  }

  /** All audio for the turn is queued at Plivo: drop a checkpoint so we learn when it's heard. */
  private finishTurnAudio(turn: Turn): void {
    this.current = undefined;
    turn.metrics.audioMs = Math.round(turn.bytesSent / ULAW_BYTES_PER_MS);
    if (turn.bytesSent === 0) {
      this.recordMetrics(turn);
      turn.onPlayed?.();
      this.armIdle();
      return;
    }
    turn.checkpoint = `turn-${turn.id}`;
    this.playing = turn;
    if (!this.plivo?.checkpoint(turn.checkpoint)) {
      this.playing = undefined;
      this.recordMetrics(turn);
      turn.onPlayed?.();
    }
  }

  private onCheckpointPlayed(name: string): void {
    const turn = this.playing;
    if (!turn || turn.checkpoint !== name) {
      this.log.debug({ stage: 'playback', name }, 'Stale checkpoint ignored');
      return;
    }
    this.playing = undefined;
    if (turn.firstAudioAt) turn.metrics.playbackMs = Math.round(performance.now() - turn.firstAudioAt);
    this.log.info({ stage: 'playback', event: 'played', turn: turn.id, playbackMs: turn.metrics.playbackMs, audioMs: turn.metrics.audioMs }, 'Playback finished');
    this.recordMetrics(turn);
    turn.onPlayed?.();
    this.armIdle();
  }

  /**
   * Caller barge-in: stop generating, flush Plivo's queue, and keep in history only the part of
   * our reply the caller most likely heard (estimated from elapsed playback time), so the model
   * doesn't believe it said things that were cut off.
   */
  private interrupt(reasonText: string): void {
    // `playing` (older turn still audible) and `current` (newer turn generating) can both exist.
    const turns = [...new Set([this.playing, this.current].filter((t): t is Turn => !!t))];
    if (!turns.length) return;
    if (this.playing || turns.some((t) => t.bytesSent > 0)) this.plivo?.clearAudio();
    this.current = this.playing = undefined;
    for (const turn of turns) this.cancelTurn(turn, reasonText);
  }

  private cancelTurn(turn: Turn, reasonText: string): void {
    turn.abort.abort();
    const playedBytes = turn.firstAudioAt ? (performance.now() - turn.firstAudioAt) * ULAW_BYTES_PER_MS : 0;
    const heard = turn.sentences.filter((s) => s.endByte <= playedBytes).map((s) => s.text);
    const heardText = heard.length ? heard.join(' ') + ' —' : '';
    const last = this.history.at(-1);
    if (turn.kind === 'reply' && turn.recordedReply && last?.role === 'model' && last.text === turn.recordedReply) {
      // Full reply was already recorded but is only partly audible: keep just what was heard.
      if (heardText) last.text = heardText;
      else this.history.pop();
    } else if (turn.kind === 'reply' && heardText && last?.role === 'user') {
      this.addHistory('model', heardText);
    }
    turn.onPlayed?.();
    turn.metrics.interrupted = true;
    this.recordMetrics(turn);
    this.log.info(
      { stage: 'turn', event: 'barge_in', turn: turn.id, heardSentences: heard.length, queuedSentences: turn.sentences.length, superseded: reasonText === '(superseded)' },
      'Caller interrupted — cleared queued audio',
    );
  }

  // ------------------------------------------------------------------------------------------
  // History, idle handling, metrics, teardown
  // ------------------------------------------------------------------------------------------

  private addHistory(role: ChatMessage['role'], text: string): void {
    const last = this.history.at(-1);
    // Gemini expects alternating roles; merge consecutive same-role messages (e.g. caller
    // spoke twice while the model's reply was cancelled before anything was heard).
    if (last && last.role === role) last.text = `${last.text} ${text}`;
    else this.history.push({ role, text });
    // Bound memory: keep the most recent messages, and make sure we still start with a user turn.
    const max = config.gemini.maxHistoryMessages;
    if (this.history.length > max) this.history = this.history.slice(-max);
    while (this.history[0]?.role === 'model') this.history.shift();
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private armIdle(): void {
    this.clearIdle();
    if (this.phase !== 'active') return;
    const delay = this.nudged ? config.conversation.idleHangupMs : config.conversation.idleNudgeMs;
    this.idleTimer = setTimeout(() => {
      if (this.phase !== 'active' || this.current || this.playing) return; // re-armed when they finish
      // Caller was heard recently or is mid-utterance: not idle, check again later (audit fix #2).
      if (this.userFinals.length || this.interim || performance.now() - this.lastSpeechAt < delay) {
        this.armIdle();
        return;
      }
      if (!this.nudged) {
        this.nudged = true;
        this.log.info({ stage: 'turn', event: 'idle_nudge' }, 'Caller silent, nudging');
        void this.speakScripted(this.character.idleNudge);
      } else {
        this.log.info({ stage: 'turn', event: 'idle_hangup' }, 'Caller silent again, saying goodbye');
        void this.speakScripted(this.character.goodbye).then((played) => {
          if (played) void this.end('idle_timeout', true);
        });
      }
    }, delay);
  }

  private recordMetrics(turn: Turn): void {
    if (this.metrics.includes(turn.metrics)) return;
    this.metrics.push(turn.metrics);
    if (this.metrics.length > 200) this.metrics.shift();
    this.log.info({ stage: 'metrics', event: 'turn_metrics', ...turn.metrics }, 'Turn latency');
  }

  /** Per-stage latency summary (median / max) over this call's reply turns. */
  latencySummary(): Record<string, { n: number; p50: number; max: number }> {
    const keys: (keyof TurnMetrics)[] = ['endOfTurnDetectMs', 'llmFirstTokenMs', 'llmFirstSentenceMs', 'ttsFirstByteMs', 'responseLatencyMs', 'voiceToVoiceMs'];
    const out: Record<string, { n: number; p50: number; max: number }> = {};
    for (const k of keys) {
      const vals = this.metrics
        .filter((m) => m.kind === 'reply')
        .map((m) => m[k])
        .filter((v): v is number => typeof v === 'number')
        .sort((a, b) => a - b);
      if (vals.length) out[k] = { n: vals.length, p50: vals[Math.floor((vals.length - 1) / 2)]!, max: vals[vals.length - 1]! };
    }
    return out;
  }

  /** Idempotent teardown. `hangup` also asks Plivo to end the call (if it isn't already over). */
  async end(reason: string, hangup: boolean): Promise<void> {
    if (this.phase === 'ending' || this.phase === 'ended') return;
    this.phase = 'ending';
    this.clearIdle();
    if (this.turnEndTimer) clearTimeout(this.turnEndTimer);
    this.current?.abort.abort();
    this.playing?.abort.abort();
    this.current = this.playing = undefined;
    this.stt?.close();
    this.plivo?.close(1000, reason);
    if (hangup) {
      try {
        await hangupCall(this.callUuid);
      } catch (err) {
        this.log.warn({ stage: 'plivo', err: (err as Error).message }, 'Hangup request failed');
      }
    }
    this.phase = 'ended';
    this.log.info(
      {
        stage: 'call',
        event: 'session_end',
        reason,
        durationSec: Math.round((Date.now() - this.createdAt) / 1000),
        turns: this.metrics.filter((m) => m.kind === 'reply').length,
        latency: this.latencySummary(),
      },
      'Call session ended',
    );
  }
}
