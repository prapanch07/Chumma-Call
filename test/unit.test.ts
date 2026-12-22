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
  // Short line (< 12 chars) is held back and only released on flush.
  assert.deepEqual(s.push('**ആഹാ** 😂 [laughs] കിടു! '), []);
  assert.equal(s.flush(), 'ആഹാ കിടു!');
  assert.deepEqual(s.push('**ആഹാ** 😂 കിടു! അടിപൊളി ആയിട്ടുണ്ട്! '), ['ആഹാ കിടു! അടിപൊളി ആയിട്ടുണ്ട്!']);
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
