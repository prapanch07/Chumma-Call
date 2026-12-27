/**
 * Environment configuration. Everything secret comes from Worker secrets/vars (or process.env
 * for local scripts); nothing is hardcoded.
 *
 * Cloudflare Workers hand bindings to each request instead of exposing them at import time, so
 * config is built lazily: the Worker / Durable Object calls `initConfig(env)` before doing any
 * work, and every module reads the live `config` binding afterwards.
 */

type EnvSource = Record<string, unknown>;
let SRC: EnvSource = {};

function readEnv(name: string): string | undefined {
  const v = SRC[name];
  return typeof v === 'string' ? v : undefined;
}

function required(name: string): string {
  const v = readEnv(name)?.trim();
  if (!v) throw new Error(`Missing required environment variable ${name} (see .env.example)`);
  return v;
}

function optional(name: string, fallback: string): string {
  const v = readEnv(name)?.trim();
  return v ? v : fallback;
}

function num(name: string, fallback: number): number {
  const raw = readEnv(name)?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Environment variable ${name} must be a number, got "${raw}"`);
  return n;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = readEnv(name)?.trim().toLowerCase();
  if (!raw) return fallback;
  return raw === 'true' || raw === '1' || raw === 'yes';
}

function loadConfig() {
  // Optional: the Worker normally uses the origin of the incoming request. Set it only when the
  // public URL differs from what the Worker sees (e.g. `wrangler dev` behind an ngrok tunnel).
  const publicBaseUrl = optional('PUBLIC_BASE_URL', '').replace(/\/+$/, '');
  if (publicBaseUrl && !/^https:\/\//.test(publicBaseUrl)) {
    throw new Error('PUBLIC_BASE_URL must start with https:// (Plivo needs https and wss)');
  }

  const sttLanguage = optional('STT_LANGUAGE', 'multi');

  return {
    logLevel: optional('LOG_LEVEL', 'info'),
    /** Log transcripts and replies verbatim. Off by default: conversation content is personal data. */
    logConversation: bool('LOG_CONVERSATION', false),
    publicBaseUrl,
    /** Optional password the dashboard must send to place calls. */
    dashboardToken: optional('DASHBOARD_TOKEN', ''),
    /** Where the dashboard is hosted (Cloudflare Pages). Used for CORS and the / redirect. */
    dashboardUrl: optional('DASHBOARD_URL', 'https://chummacall.pages.dev').replace(/\/+$/, ''),

    plivo: {
      authId: required('PLIVO_AUTH_ID'),
      authToken: required('PLIVO_AUTH_TOKEN'),
      phoneNumber: required('PLIVO_PHONE_NUMBER'),
      apiBase: optional('PLIVO_API_BASE', 'https://api.plivo.com'),
      verifySignatures: bool('PLIVO_VERIFY_SIGNATURES', true),
      noiseCancellation: bool('PLIVO_NOISE_CANCELLATION', true),
      /** Record every answered call (both sides, mp3); listed on the dashboard's Recordings page. */
      recordCalls: bool('RECORD_CALLS', true),
      /** Hard cap on call length in seconds (Plivo `time_limit`). */
      callTimeLimitSec: num('CALL_TIME_LIMIT_SEC', 600),
      ringTimeoutSec: num('CALL_RING_TIMEOUT_SEC', 45),
    },

    stt: {
      /** Plivo STT uses the Plivo Auth ID/Token. STT_API_KEY is accepted as an override for the token. */
      authId: optional('STT_AUTH_ID', readEnv('PLIVO_AUTH_ID') ?? ''),
      authToken: optional('STT_API_KEY', readEnv('PLIVO_AUTH_TOKEN') ?? ''),
      model: optional('STT_MODEL', 'mayna-v1'),
      /** `ml` for Malayalam, or `multi` together with STT_LANGUAGES (e.g. `ml,en`) for code-switched speech. */
      language: sttLanguage,
      languages: optional('STT_LANGUAGES', 'ml,en'),
      /** Phrase-ending silence used by Plivo STT (96..192 ms). */
      endpointingMs: num('STT_ENDPOINTING_MS', 192),
      /** Send UtteranceEnd this long after the last word (1000..5000). */
      utteranceEndMs: num('STT_UTTERANCE_END_MS', 1000),
      keyterms: optional('STT_KEYTERMS', 'Thangan,Chettan'),
    },

    gemini: {
      apiKey: required('GEMINI_API_KEY'),
      model: optional('GEMINI_MODEL', 'gemini-3.5-flash-lite'),
      /** MINIMAL | LOW | MEDIUM | HIGH. gemini-3.8-flash does not accept MINIMAL. */
      thinkingLevel: optional('GEMINI_THINKING_LEVEL', 'MINIMAL'),
      temperature: num('GEMINI_TEMPERATURE', 0.9),
      maxOutputTokens: num('GEMINI_MAX_OUTPUT_TOKENS', 300),
      firstTokenTimeoutMs: num('GEMINI_FIRST_TOKEN_TIMEOUT_MS', 5000),
      /** Fire a second, parallel request if the first hasn't started replying by then (0 = off). */
      hedgeAfterMs: num('GEMINI_HEDGE_MS', 1200),
      /** Max number of messages (user+model) kept per call. */
      maxHistoryMessages: num('GEMINI_MAX_HISTORY_MESSAGES', 24),
    },

    elevenlabs: {
      apiKey: required('ELEVENLABS_API_KEY'),
      voiceId: required('ELEVENLABS_VOICE_ID'),
      modelId: optional('ELEVENLABS_MODEL_ID', 'eleven_v4_turbo'),
      /** Empty = let the model detect language (best for mixed Malayalam/English). */
      languageCode: optional('ELEVENLABS_LANGUAGE_CODE', ''),
      apiBase: optional('ELEVENLABS_API_BASE', 'https://api.elevenlabs.io'),
      stability: num('ELEVENLABS_STABILITY', 0.45),
      similarityBoost: num('ELEVENLABS_SIMILARITY_BOOST', 0.8),
      speed: num('ELEVENLABS_SPEED', 1.0),
      requestTimeoutMs: num('ELEVENLABS_TIMEOUT_MS', 10000),
    },

    character: {
      /**
       * "full" (default): the Churuli film character, unfiltered. For calls to your own phone only.
       * "clean": same character, Kerala slang and teasing, no swearing.
       */
      profanity: (() => {
        const v = optional('CHARACTER_PROFANITY', 'full').toLowerCase();
        if (v !== 'clean' && v !== 'full') throw new Error('CHARACTER_PROFANITY must be "clean" or "full"');
        return v as 'clean' | 'full';
      })(),
    },

    conversation: {
      /** After the STT says the phrase ended, wait this long for more speech before answering. */
      turnEndGraceMs: num('TURN_END_GRACE_MS', 350),
      /** Interim transcript length (chars, excluding spaces) that counts as a real interruption. */
      bargeInMinChars: num('BARGE_IN_MIN_CHARS', 3),
      /** Nudge the caller after this much silence, hang up after a second one. */
      idleNudgeMs: num('IDLE_NUDGE_MS', 20000),
      idleHangupMs: num('IDLE_HANGUP_MS', 20000),
    },
  } as const;
}

type AppConfig = ReturnType<typeof loadConfig>;

/** Live binding: valid after `initConfig()`. */
export let config: AppConfig = undefined as unknown as AppConfig;

/** Build (once per isolate) and validate config from Worker bindings or process.env. */
export function initConfig(env: EnvSource): AppConfig {
  if (config) return config;
  SRC = env;
  config = loadConfig();
  return config;
}
