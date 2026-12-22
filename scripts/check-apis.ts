/**
 * Pre-flight check against the REAL services (no mocks). Run before placing a call:
 *   npm run check:apis
 *
 *  1. Plivo   — credentials + account balance
 *  2. Gemini  — character reply streamed sentence-by-sentence (latency to first token/sentence)
 *  3. ElevenLabs — Malayalam TTS as ulaw_8000 (latency to first byte, format sanity)
 *  4. Plivo STT  — feed that μ-law audio at real-time pace and read back the transcript
 *     (proves TTS output and STT input formats are telephone-compatible end to end)
 */
import { config, initConfig } from '../src/config.js';
import { logger } from '../src/logger.js';
import { getCharacter } from '../src/character.js';
import { openNodeSocket } from './nodeSocket.js';
import { getAccount } from '../src/services/plivo.js';
import { streamReplySentences, type ReplyStreamStats } from '../src/services/gemini.js';
import { streamTts, type TtsStats } from '../src/services/elevenlabs.js';
import { SttStream } from '../src/services/stt.js';

initConfig(process.env);
const ACTIVE_CHARACTER = getCharacter();
const log = logger.child({ script: 'check-apis' });
const results: Record<string, string> = {};

async function step<T>(name: string, fn: () => Promise<T>): Promise<T | undefined> {
  const t0 = performance.now();
  try {
    const r = await fn();
    results[name] = `OK (${Math.round(performance.now() - t0)} ms)`;
    return r;
  } catch (err) {
    results[name] = `FAILED: ${(err as Error).message}`;
    log.error({ step: name, err: (err as Error).message }, 'Check failed');
    return undefined;
  }
}

await step('plivo_account', async () => {
  const a = await getAccount();
  log.info({ accountType: a.account_type, cashCredits: a.cash_credits }, 'Plivo account OK');
});

await step('gemini_stream', async () => {
  const stats: ReplyStreamStats = { chars: 0 };
  const sentences: string[] = [];
  const t0 = performance.now();
  let firstSentenceMs: number | undefined;
  for await (const s of streamReplySentences(
    ACTIVE_CHARACTER.systemPrompt,
    [
      { role: 'user', text: '(ഫോൺ കോൾ കണക്റ്റ് ആയി)' },
      { role: 'model', text: ACTIVE_CHARACTER.greeting },
      { role: 'user', text: 'ചേട്ടാ, ഇന്ന് ഭയങ്കര ചൂടാണല്ലോ. എന്താ പരിപാടി?' },
    ],
    new AbortController().signal,
    stats,
  )) {
    firstSentenceMs ??= Math.round(performance.now() - t0);
    sentences.push(s);
  }
  log.info({ model: config.gemini.model, firstTokenMs: stats.firstTokenMs, firstSentenceMs, totalMs: stats.totalMs, sentences }, 'Gemini reply');
});

const ttsText = 'ഹലോ, ഞാൻ തങ്കൻ ചേട്ടനാ. ഇന്ന് നല്ല ചൂടാണ്, നമുക്കൊരു ചായ കുടിച്ചാലോ?';
const audio = await step('elevenlabs_tts', async () => {
  const stats: TtsStats = { bytes: 0 };
  const parts: Buffer[] = [];
  for await (const c of streamTts(ttsText, new AbortController().signal, stats)) parts.push(c);
  const buf = Buffer.concat(parts);
  const head = buf.subarray(0, 4).toString('ascii');
  log.info(
    { model: config.elevenlabs.modelId, firstByteMs: stats.firstByteMs, totalMs: stats.totalMs, bytes: buf.length, audioSec: +(buf.length / 8000).toFixed(2), header: head === 'RIFF' ? 'WAV (stripped)' : 'raw μ-law' },
    'ElevenLabs TTS OK',
  );
  if (buf.length < 4000) throw new Error(`suspiciously little audio (${buf.length} bytes)`);
  return buf;
});

if (audio) {
  await step('plivo_stt_roundtrip', async () => {
    const stt = new SttStream(log, openNodeSocket);
    const finals: string[] = [];
    let firstInterimMs: number | undefined;
    const t0 = performance.now();
    const done = new Promise<void>((resolve, reject) => {
      stt.on('transcript', (t) => {
        if (t.text && firstInterimMs === undefined) firstInterimMs = Math.round(performance.now() - t0);
        if (t.isFinal && t.text) finals.push(t.text);
      });
      stt.on('error', reject);
      stt.on('closed', () => resolve());
    });
    stt.connect();
    // Feed 20 ms frames (160 bytes) at real-time pace, like Plivo does, then 1.5 s of μ-law silence (0xFF).
    const frames: Buffer[] = [];
    for (let o = 0; o < audio.length; o += 160) frames.push(audio.subarray(o, o + 160));
    for (let i = 0; i < 75; i++) frames.push(Buffer.alloc(160, 0xff));
    const audioEndAt = t0 + (audio.length / 8000) * 1000;
    for (const f of frames) {
      stt.sendAudio(f);
      await new Promise((r) => setTimeout(r, 20));
    }
    stt.close();
    await Promise.race([done, new Promise((r) => setTimeout(r, 5000))]);
    log.info({ firstInterimMs, finals, expected: ttsText, framesSent: stt.framesSent, msAfterAudioEnd: Math.round(performance.now() - audioEndAt) }, 'STT round-trip');
    if (!finals.length) throw new Error('No transcript returned');
  });
}

console.log('\n=== API check summary ===');
for (const [k, v] of Object.entries(results)) console.log(`${k.padEnd(22)} ${v}`);
const failed = Object.values(results).some((v) => v.startsWith('FAILED'));
process.exit(failed ? 1 : 0);
