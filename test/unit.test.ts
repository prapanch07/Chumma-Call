import './env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { SentenceSplitter } from '../src/services/gemini.js';
import { buildStreamXml, streamUrlFor, verifyStreamSignature } from '../src/services/plivo.js';
import { validatePhone } from '../src/util/phone.js';
import { AsyncQueue } from '../src/util/asyncQueue.js';

test('SentenceSplitter emits complete Malayalam sentences from token chunks', () => {
  const s = new SentenceSplitter();
  const out: string[] = [];
  for (const chunk of ['ഹ ഹ, എടാ മോനേ', '... ചൂടോ? ', 'നീ ഇപ്പോഴാണോ അറിയുന്നേ. ', 'ഞാൻ പണ്ടേ', ' പറഞ്ഞതാ']) out.push(...s.push(chunk));
  const rest = s.flush();
  assert.deepEqual(out, ['ഹ ഹ, എടാ മോനേ... ചൂടോ?', 'നീ ഇപ്പോഴാണോ അറിയുന്നേ.']);
  assert.equal(rest, 'ഞാൻ പണ്ടേ പറഞ്ഞതാ');
});

test('SentenceSplitter strips markdown, emojis and stage directions', () => {
  const s = new SentenceSplitter();
  assert.deepEqual(s.push('**ആഹാ** 😂 [laughs] കിടു! '), ['ആഹാ കിടു!']);
  // After the first piece, short sentences (< 12 chars) are held back until more text arrives.
  assert.deepEqual(s.push('ഹ ഹ! '), []);
  assert.deepEqual(s.push('അടിപൊളി ആയിട്ടുണ്ട്! '), ['ഹ ഹ! അടിപൊളി ആയിട്ടുണ്ട്!']);
});

test('SentenceSplitter lets a short opening reaction through at a comma', () => {
  const s = new SentenceSplitter();
  assert.deepEqual(s.push('എടാ മോനേ, നീ എന്താ'), ['എടാ മോനേ,']);
  assert.deepEqual(s.push(' ഈ പറയുന്നേ, ഹേ? '), ['നീ എന്താ ഈ പറയുന്നേ, ഹേ?']);
  // A 2-3 letter reaction alone is too short to send on its own.
  const t = new SentenceSplitter();
  assert.deepEqual(t.push('ആ, '), []);
});

test('SentenceSplitter cuts very long clauses at a comma', () => {
  const s = new SentenceSplitter();
  const long = 'ഇത് ഒരു വളരെ നീണ്ട വാക്യമാണ് കേട്ടോ മോനേ, ' + 'അത് കഴിഞ്ഞിട്ടും തീരാതെ പോകുന്ന ഒരു വാക്യം '.repeat(2);
  const out = s.push(long);
  assert.equal(out.length, 1);
  assert.ok(out[0]!.endsWith(','));
});

test('Stream XML is bidirectional μ-law 8k with the wss URL in the body', () => {
  const xml = buildStreamXml('1234-abcd', 'https://example.trycloudflare.com');
  assert.match(xml, /<Stream bidirectional="true" keepCallAlive="true" contentType="audio\/x-mulaw;rate=8000"/);
  assert.match(xml, />wss:\/\/example\.trycloudflare\.com\/ws\/call\/1234-abcd<\/Stream>/);
  assert.match(xml, /extraHeaders="sessionKey=1234abcd"/);
  // Background recording comes first so the whole call is captured, then the stream.
  assert.match(xml, /<Record recordSession="true" redirect="false" fileFormat="mp3"[^>]*\/>\s*<Stream /);
});

test('Stream upgrade signature matches the documented canonical form', () => {
  const url = streamUrlFor('call-1', 'https://example.trycloudflare.com');
  const nonce = 'n0nce';
  const sig = crypto.createHmac('sha256', 'test-token').update(`${url}.${nonce}`).digest('base64');
  assert.equal(verifyStreamSignature(url, { 'x-plivo-signature-v3': sig, 'x-plivo-signature-v3-nonce': nonce }), true);
  assert.equal(verifyStreamSignature(url, { 'x-plivo-signature-v3': `other,${sig}`, 'x-plivo-signature-v3-nonce': nonce }), true);
  assert.equal(verifyStreamSignature(url, { 'x-plivo-signature-v3': sig, 'x-plivo-signature-v3-nonce': 'x' }), false);
  assert.equal(verifyStreamSignature(url, {}), false);
});

test('Phone validation', () => {
  assert.deepEqual(validatePhone('+91 98765 43210'), { ok: true, number: '+919876543210' });
  assert.equal(validatePhone('9876543210').ok, false);
  assert.equal(validatePhone('+9112345').ok, false);
  assert.equal(validatePhone('+915876543210').ok, false);
  assert.equal(validatePhone('+14155550123').ok, true);
  assert.equal(validatePhone('+918000000000', '+918000000000').ok, false);
  assert.equal(validatePhone(12345).ok, false);
});

test('AsyncQueue delivers in order, ends, and propagates errors', async () => {
  const q = new AsyncQueue<number>();
  setTimeout(() => { q.push(1); q.push(2); q.end(); }, 5);
  const got: number[] = [];
  for await (const n of q) got.push(n);
  assert.deepEqual(got, [1, 2]);

  const q2 = new AsyncQueue<number>();
  setTimeout(() => q2.fail(new Error('boom')), 5);
  await assert.rejects(async () => { for await (const _ of q2) { /* */ } }, /boom/);
});

test('Scenario survives the answer_url query round trip (Malayalam + English) and is sanitised', async () => {
  const { encodeScenario, decodeScenario, sanitizeScenario } = await import('../src/util/scenario.js');
  const s = sanitizeScenario({ targetName: ' Gautham ', callerName: 'തങ്കൻ ചേട്ടൻ', reason: 'നീ എന്താടാ group call\n എടുക്കാഞ്ഞേ', extra: 'ignored' });
  assert.deepEqual(s, { targetName: 'Gautham', callerName: 'തങ്കൻ ചേട്ടൻ', reason: 'നീ എന്താടാ group call എടുക്കാഞ്ഞേ' });
  const enc = encodeScenario(s);
  assert.match(enc, /^[A-Za-z0-9_-]+$/); // URL-safe
  assert.deepEqual(decodeScenario(enc), s);
  assert.deepEqual(decodeScenario('%%%not-base64'), {});
  assert.equal(sanitizeScenario({ reason: 'x'.repeat(500) }).reason?.length, 240);
});

test('Call persona opens with "Hello, <target> alle?" and carries name + reason into the prompt', async () => {
  const { getCharacter, buildCallPersona } = await import('../src/character.js');
  const p = buildCallPersona(getCharacter(), { targetName: 'Gautham', callerName: 'Thangan Chettan', reason: 'group call എടുക്കാഞ്ഞത്' });
  assert.equal(p.openingLine, 'ഹലോ, Gautham അല്ലേ?');
  assert.match(p.systemPrompt, /your name is "Thangan Chettan"/);
  assert.match(p.systemPrompt, /group call എടുക്കാഞ്ഞത്/);
  const anon = buildCallPersona(getCharacter(), {});
  assert.equal(anon.openingLine, 'ഹലോ?');
  assert.match(anon.systemPrompt, /your name is "തങ്കൻ ചേട്ടൻ"/);
});
