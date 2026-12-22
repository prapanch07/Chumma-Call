# Implementation audit: 2026-12-22

The audit covers three things: the code as it exists, checks against the official documentation, and the tests that could be run.

**Credentials:** `.env` has no credentials. Every API key, the Plivo number and `PUBLIC_BASE_URL` are empty, so **no API request or phone call could be tested.**

**Evidence labels used below:**
- **[code]**: verified by reading the code
- **[local]**: verified by running it locally with dummy credentials
- **[docs]**: verified against official documentation
- **[not tested]**: could not be tested

---

## A. Existing architecture

**Important:** the audit brief assumes the app uses **ElevenLabs Agents** (and possibly Groq). **It doesn't.** The code has no Agents, Groq or SIP integration. **[code]**

What the code actually does:

```
Your laptop (Node 22 + Fastify) ── ngrok tunnel ── Plivo ── PSTN ── callee's mobile
   │
   ├─ Plivo Voice API ........ places the call (POST /Call/), answer webhook returns <Stream> XML
   ├─ Plivo audio stream ..... bidirectional WebSocket, 8 kHz μ-law in both directions
   ├─ Plivo STT "Mayna" ...... realtime Malayalam / Malayalam+English transcription
   ├─ Gemini (gemini-3.5-flash-lite) ... character brain: system prompt + per-call history, streamed
   └─ ElevenLabs TTS ......... voice only: /v1/text-to-speech/{voice}/stream, ulaw_8000
```

| Provider | Responsibility |
|---|---|
| **Plivo** | Telephony (places the call, carries the audio) and speech-to-text. **It's essential.** |
| **ElevenLabs** | Text-to-speech only, using your `ELEVENLABS_VOICE_ID`. No agent, prompt or language is configured inside ElevenLabs. |
| **Gemini** | Generates replies. The personality lives in `src/character.ts`, not in an ElevenLabs agent. |
| **Your backend** | The orchestrator: end-of-turn detection, interruptions, history, and the latency metrics. |

### Could ElevenLabs Agents do it instead? [docs]
Yes. ElevenLabs Agents can place outbound calls with `POST /v1/convai/twilio/outbound-call` or `POST /v1/convai/sip-trunk/outbound-call`, and Plivo is an officially supported SIP trunk. However:
- **For calls to or from India, Plivo's ElevenLabs guide says "your ElevenLabs deployment must be in India".** Otherwise calls fail with *"Domestic Anchored Terms not met"*. ElevenLabs India residency is an **Enterprise feature that goes through sales**. This blocks the Agents route for a self-serve prototype calling Indian mobiles.
- Groq is not a built-in Agents LLM. It would need the custom-LLM (OpenAI-compatible) path.

The current architecture avoids that blocker. ElevenLabs only receives text over HTTPS and returns audio; it is never on the phone line, and all media stays inside Plivo's India network.

## B. Correctness

**Correct as implemented:**
- **[code] [local] [docs]** Plivo Call API parameters.
- **[code] [local] [docs]** `<Stream>` XML: bidirectional, μ-law 8 k, `keepCallAlive`.
- **[code] [local] [docs]** Stream protocol: `start`, `media`, `playAudio`, `checkpoint`, `clearAudio`, `playedStream`.
- **[code] [local] [docs]** Format check on stream start.
- **[code] [local] [docs]** Webhook signature V3. It matches the official SDK on 300 of 300 random cases.
- **[code] [local] [docs]** WebSocket-upgrade signature (the 2026-11-23 format).
- **[code] [local] [docs]** Webhook de-duplication.
- **[code] [local] [docs]** Per-call isolation: one failing call doesn't affect others or the server.
- **[code] [docs]** The audio needs no transcoding anywhere. Plivo, Mayna and ElevenLabs all use 8 kHz μ-law.
- **[code] [docs]** Gemini SDK usage: `@google/genai` 3.12, `generateContentStream`, `systemInstruction`, `thinkingLevel`, `abortSignal`.
- **[code] [docs]** Mayna query parameters: `language=multi&mayna_languages=ml,en`, `encoding=mulaw`, `sample_rate=8000`, and so on.

**Defects found and fixed in this audit** (all **[code]**; fixes are small and targeted, and typecheck, unit tests and smoke test pass after them):

| # | Problem | Fix |
|---|---|---|
| 1 | When the callee said "hello" on pickup, it barged in and cancelled the greeting, often before any audio played. The history still claimed the greeting was spoken. | The greeting is now not interruptible, and speech during it is ignored. |
| 2 | Noise or an empty utterance cleared the silence timer and nothing re-armed it, so a call could sit silent (and billed) until the 600 s limit. | The timer now defers to recent speech and re-arms; empty utterances re-arm it. |
| 3 | If the caller spoke during the idle goodbye, the bot still hung up on them. | Hang up only if the goodbye actually played to the end. |
| 4 | On STT failure, the bot asked a question ("what did you say?") and then hung up. | It now says the goodbye line. |
| 5 | A refused STT upgrade (5xx) scheduled two reconnects and leaked a socket. | A refusal is now handled once. |
| 6 | The STT reconnect budget never reset, so a fourth brief drop in a long call killed STT. | The budget resets on every successful connect. |

**Open risk (not a code defect):**

| Risk | Evidence |
|---|---|
| **`eleven_v4_turbo` may not be accepted by the HTTP `/stream` TTS endpoint.** The official docs only confirm v4 Turbo on the *Text to Dialogue WebSocket*. If it isn't accepted, every TTS request fails and the caller hears silence. `eleven_v3` is documented for the TTS API and supports Malayalam. | [docs], [not tested] |

The fix for this risk is configuration, not code. `npm run check:apis` tests it first. If it fails, set `ELEVENLABS_MODEL_ID=eleven_v3` (1 credit per character, possibly slower).

## C. Missing or incomplete functionality

Nothing structural is missing for the intended experience. Remaining items:
1. **Credentials and a tunnel URL.** These block every live test.
2. **A Plivo India-region account with KYC and a rented Indian number** (see D).
3. **Optional latency improvements, not yet applied** because there are no measurements:
   - Fetch TTS for sentence N+1 while sentence N plays, so short sentences have no gap between them.
   - Lower `GEMINI_FIRST_TOKEN_TIMEOUT_MS` from 8 s to about 4 s, so the worst-case silence on a stalled Gemini drops from about 17 s to about 9 s.

## D. India compatibility

**Verdict:** the code can call Indian mobiles. The blocker is your Plivo account, not the code. **[docs], [not tested]**

**Recommended route: India-region Plivo account.**
- **Account region:** an India-region Plivo organisation is chosen at signup and can't be changed later, but you can add an India organisation under the same login.
- **KYC:**
  - An individual can sign up as a sole proprietor using DigiLocker (Aadhaar). Fixed-line review is usually automated, in about 5 minutes.
  - An individual account gets up to 5 fixed-line numbers, a ₹5,000/month usage cap, and 5 concurrent calls.
  - **Docs: calls are "for business purposes only".**
- **Caller ID:** a **rented Indian fixed-line number** (₹200/month).
  - Fixed-line numbers are for service and transactional calls only; promotional content is prohibited.
  - TRAI now classes AI-voice calls as A2P, and complaints can suspend KYC.
- **Payment:** Indian cards only.

**US/global Plivo account:**
- Calls go over international routes at international rates, showing a US caller ID.
- Trial accounts can only call verified sandbox numbers.
- Unverified on Plivo's docs: the US-to-India rate, and whether Indian carriers deliver or label these calls.
- **Not recommended.**

**What the code needs for India: nothing.** Set `PLIVO_PHONE_NUMBER` to the approved Indian number. A number without an accepted compliance application fails with a `400` that `/call` reports clearly.

## E. Latency assessment

**Nothing has been measured yet; no call has been made.** Every turn logs `turn_metrics` (end-of-turn detection, Gemini first token and first sentence, ElevenLabs first byte, response latency, voice-to-voice), and `session_end` prints the median and maximum for each.

**What the design guarantees [code]:**
- Every stage streams:
  - Audio goes to the STT as it arrives.
  - Gemini tokens are cut into sentences while generating.
  - ElevenLabs audio is forwarded chunk by chunk.
  - Nothing waits for a complete file or a complete reply.
- Barge-in clears Plivo's queue and aborts Gemini and ElevenLabs.
- Only one response runs at a time.

**Fixed delays set by configuration** (configuration values, not measurements):
- The end of the caller's turn is declared at the earlier of:
  - STT phrase end (192 ms of silence) plus a 500 ms grace period, or
  - `UtteranceEnd`, 1 s after the last word.
- So **about 0.7–1.0 s** passes after the caller stops before the request to Gemini goes out.

**Likely bottlenecks, to confirm with the first call's metrics:**
1. End-of-turn wait. Tune `TURN_END_GRACE_MS`.
2. Gemini time to first sentence.
3. ElevenLabs time to first byte. v3 is likely slower than v4 Turbo if you have to fall back to it.

## F. Pricing (official pages, 2026-12-22)

**Per 5-minute call** (India region; Plivo rates exclude GST):

| Item | Rate | Cost |
|---|---|---|
| Plivo call to an Indian mobile | ₹0.38/min, billed in 30 s pulses | ₹1.90 |
| Plivo audio streaming | included | ₹0 |
| Plivo STT (Mayna) | ₹9/hour of connected time | ₹0.75 |
| Gemini 3.5 Flash-Lite | Free tier: ₹0 (free-tier data **may be used for training**). Paid: $0.30 per 1M input / $2.50 per 1M output tokens | about $0.008 if paid |
| ElevenLabs TTS | About 1,560 characters (*assumes the AI talks 40% of the time at 13 chars/s*) | About 780 credits on v4 Turbo (0.5 credit/char, inferred from $0.04 per 1K) or 1,560 on v3 |

**Totals** (excluding the ₹200/month number rental and ElevenLabs):

| Usage | Plivo + STT | Gemini (paid tier) |
|---|---|---|
| 1 × 5 min | ₹2.65 | about ₹0.70 |
| 10 × 5 min | ₹26.50 | about ₹7 |
| 60 min | ₹31.80 | about ₹8 |
| 100 min | ₹53.00 | about ₹14 |

**ElevenLabs:**
- The Free plan includes 10,000 credits a month, enough for about 12 five-minute calls on v4 Turbo or about 6 on v3.
- **The Free plan has no commercial licence, requires attribution, and can't use Voice Library voices through the API.**
- Starter ($6/month, 30,000 credits) adds a commercial licence.
- ElevenLabs *Agents* minutes (15 a month on Free) **don't apply**, because this app doesn't use Agents.

**Can you do a full 5-minute call without paying anything?** Probably yes, if all of these hold:
- **Plivo:** an India-region trial with **₹1,000 free credit** (shown on plivo.com to India visitors, valid for 3 weeks) covers ₹200 rental + ₹1.90 + ₹0.75.
- **Gemini:** use the free tier.
- **ElevenLabs:** use the Free plan with a premade or your own voice.

Two points are **unverified**:
- whether trial credit can pay the number rental, and
- whether India-region trials are restricted to sandbox numbers.

KYC is mandatory either way. Don't confuse ElevenLabs' free allowance with phone connectivity: the phone line is always Plivo's, and is paid from Plivo credit.

## G. Test results

| # | Test | Result |
|---|---|---|
| 1 | Backend starts | ✅ **[local]** Starts with a complete config. With your current `.env` it stops at once with *"Missing required environment variable PUBLIC_BASE_URL"*, which is intended fail-fast behaviour. |
| 2 | Required env vars configured | ❌ All credentials are empty. |
| 3 | ElevenLabs authentication | ⛔ not tested (no key) |
| 4 | "Agent configuration accessible" | N/A: no ElevenLabs agent is used. The voice is set by `ELEVENLABS_VOICE_ID` (not tested) and the character by `src/character.ts` (✅ **[code]**). |
| 5 | Plivo authentication | ⛔ not tested (no credentials) |
| 6–8 | Call initiation, recipient rings, agent connects | ⛔ not tested. The webhook, XML, signature and stream handshake were exercised against a local fake Plivo client ✅ **[local]** |
| 9–13 | Malayalam understood, contextual reply, voice, multiple turns, interruptions | ⛔ not tested (needs a real call) |
| 14 | Call terminates correctly | ✅ **[local]** Teardown on stream close, hangup webhook, STT failure and SIGINT. Not tested on a real call. |
| 15 | Status and errors recorded | ✅ **[local]** Structured logs for every stage. |
| — | Typecheck, 7 unit tests, build, `npm audit` (0 vulnerabilities) | ✅ |

**No phone call has been made.** None will be placed to any number without your explicit go-ahead.

## H. Required fixes, by priority

1. **Blocker (account):** create a Plivo **India-region** organisation, complete individual KYC (DigiLocker), and rent an Indian number. Put it in `PLIVO_PHONE_NUMBER`.
2. **Blocker (configuration):** fill `.env` with the Plivo, Gemini and ElevenLabs keys, a voice ID you're allowed to use via the API, and `PUBLIC_BASE_URL` from `npm run tunnel`.
3. **Run `npm run check:apis`.** If ElevenLabs rejects `eleven_v4_turbo`, set `ELEVENLABS_MODEL_ID=eleven_v3`. This is the only configuration change that might be needed.
4. **First real call** to your own phone. Use the `turn_metrics` output to fill in section E with measured numbers.
5. **Optional, after measuring:** TTS look-ahead and a lower Gemini first-token timeout (see C.3).
