# Chumma Call: AI prank-call agent on Cloudflare Workers

Type a phone number in the dashboard and press **Call now**. The number rings, and when it's answered, an AI character talks to the caller. The first character is **Thangan Chettan**, who talks to the caller in Malayalam using your ElevenLabs voice.

The whole thing runs on Cloudflare:
- **Dashboard:** the same static page at two addresses:
  - The Worker's own address, `https://chummacall.<account>.workers.dev`. **Use this one**: some Indian ISPs drop connections to `*.pages.dev`.
  - Cloudflare Pages, at https://chummacall.pages.dev.
- **Call server:** the same Worker handles `/api/*`, the Plivo webhooks and the audio.

**Dashboard fields:**
- **Phone number** (required).
- **Their name:** the call opens with "ഹലോ, {name} അല്ലേ?".
- **Caller's name:** who the character says it is, e.g. "ഞാൻ {caller} ആണ് വിളിക്കുന്നത്". The receiver's phone only shows your Plivo number.
- **Reason for calling:** what the character brings up and keeps steering back to.

The three name and reason fields are optional.

```
Dashboard (Pages) ──POST /api/call (CORS)──► Worker ──► Plivo Call API ──► phone rings
                                                │
Plivo ──answer webhook──► Worker ──<Stream> XML──┘
Plivo ══media WebSocket══► Worker ══► Durable Object (one per call)
                                        ├─ Plivo STT "Mayna" (Malayalam / Manglish → text)
                                        ├─ Gemini Flash-Lite  (character reply, streamed)
                                        └─ ElevenLabs TTS     (reply → voice, μ-law 8 kHz) ══► back to the phone
```

Background reading: [`docs/RESEARCH.md`](docs/RESEARCH.md) (API research) and [`docs/AUDIT.md`](docs/AUDIT.md) (audit, India calling, pricing).

---

## 1. What you need

| Need | Notes |
|---|---|
| Node.js 22 or newer | Only for the tooling (`wrangler`, tests). |
| A **Cloudflare** account | The free plan works to start with (see [§8](#8-limits-and-cost-on-cloudflare)). |
| **Plivo** India-region account | KYC-approved rented Indian number as caller ID. India enabled in Geo Permissions. |
| **Gemini** API key | https://aistudio.google.com/apikey |
| **ElevenLabs** API key and voice ID | A voice you created (Voice Design) or own. |

## 2. Configure `.env`

```bash
npm install
cp .env.example .env    # if you don't have one yet
```

Fill in `PLIVO_AUTH_ID`, `PLIVO_AUTH_TOKEN`, `PLIVO_PHONE_NUMBER`, `GEMINI_API_KEY`, `ELEVENLABS_API_KEY` and `ELEVENLABS_VOICE_ID`.

**Optional:** set `DASHBOARD_TOKEN=<12+ character password>`. Without it, **anyone who has the Worker URL can place calls on your Plivo account.** Keep the link private. With it set, the dashboard shows a password field and enforces it.

## 3. Deploy to Cloudflare

```bash
npx wrangler login     # once: opens the browser to authorize this machine
npm run deploy         # Worker (call server) + dashboard (Pages)
npm run secrets        # uploads the keys from .env as encrypted Worker secrets
```

`npm run deploy` runs `deploy:worker` (the call server) and `deploy:dashboard` (Pages). To use it:

1. **Open https://chummacall.pages.dev.** It's the dashboard.

To deploy only one part, run `npm run deploy:worker` or `npm run deploy:dashboard`.

**If the Worker URL changes** (for example, a different Cloudflare account), update `WORKER_URL` in `public/common.js` and `DASHBOARD_URL` in `wrangler.jsonc`, then deploy both. The Worker only accepts browser requests from `DASHBOARD_URL` (plus its preview deployments and localhost).
2. **Enter the phone number** (10 digits; `+91` is added for you), plus the access password if you set `DASHBOARD_TOKEN`.
3. **Press Call now.** The status line follows the call live: ringing, connected (with a timer), then how it ended (declined, no answer, or the call length).
4. **Recordings:** the **Recordings →** link on the dashboard lists the recorded calls from the last 30 days, newest first. Each one shows who was called, the caller name and the reason, with a Play button and a download link. Only calls placed by Chumma Call appear; other recordings on the same Plivo account are skipped.

Every answered call is recorded in full by Plivo (mp3, both sides mixed). Turn this off with `RECORD_CALLS=false`. Plivo keeps recordings free for 90 days. **Without `DASHBOARD_TOKEN`, anyone who has the Worker URL can listen to the recordings,** so keep the link private or set a password. Recording people without telling them may also be illegal where they live.

Plivo needs no console setup, because every call carries its own webhook URLs, built from the Worker's address. Re-run `npm run secrets` after changing any key in `.env`.

Non-secret settings live in `wrangler.jsonc` under `vars`: `GEMINI_MODEL`, `CHARACTER_PROFANITY` (`full` or `clean`) and `LOG_LEVEL`. Edit them there and run `npm run deploy` again.

### Watching calls live

```bash
npm run logs     # streams the Worker's structured logs (wrangler tail)
```

Logs are also kept in the Cloudflare dashboard under **Workers & Pages → chummacall → Logs**. Each turn writes a `turn_metrics` line with per-stage latency. When the call ends, a `session_end` line prints the median and maximum for each stage.

## 4. Running locally (optional)

`wrangler dev` runs the same Worker in Cloudflare's runtime on your machine. Plivo still needs a public URL, so put ngrok in front of it:

```bash
npm run tunnel                                   # terminal 1: ngrok → port 8787; copy the https URL
npx wrangler dev --var PUBLIC_BASE_URL:https://xxxx.ngrok-free.app   # terminal 2
# open http://localhost:8787 (or the ngrok URL) for the dashboard
```

`wrangler dev` reads secrets from `.env`. Values in `.env` override `vars` locally, so the `GEMINI_MODEL` in `.env` is the one that applies here.

## 5. Endpoints

| Method | Path | Purpose |
|---|---|---|
| GET | `/` | Dashboard (static asset) |
| GET | `/api/call/:requestUuid` | Live status of a call (`queued`, `ringing`, `answered`, `ended` with how it ended); the dashboard polls it |
| GET | `/api/recordings?offset=0` | Recorded calls made by this app, newest first (`DASHBOARD_TOKEN` if set) |
| GET | `/api/recordings/:id/audio` | That recording's mp3, proxied from Plivo (`DASHBOARD_TOKEN` if set) |
| POST | `/api/call` | `{"phoneNumber":"+91…","targetName":"…","callerName":"…","reason":"…"}`, plus `Authorization: Bearer <DASHBOARD_TOKEN>` if a token is set |
| POST | `/webhooks/plivo/answer` | Returns the `<Stream>` XML (Plivo-signed) |
| POST | `/webhooks/plivo/status` | Ring/hangup and stream status (Plivo-signed) |
| GET | `/health` | Status, model and character mode |
| WS | `/ws/call/:callUuid` | Plivo bidirectional audio, routed to that call's Durable Object (Plivo-signed upgrade) |

## 6. How a call works

**Durable Object per call.** A call is several separate requests: the answer webhook, the media WebSocket and the hangup webhook. All of them are routed by `CallUUID` to one Durable Object. It holds the Plivo socket, the STT socket, timers and the conversation history, so calls never share state.

**Audio formats.** Everything stays μ-law at 8 kHz mono, the phone network's own format:
- Plivo streams it (`contentType="audio/x-mulaw;rate=8000"`, checked against `start.mediaFormat`).
- Plivo STT takes it as-is (`encoding=mulaw&sample_rate=8000`).
- ElevenLabs returns it (`ulaw_8000`).
- Plivo plays it.

The only processing is base64 encoding and decoding; nothing is resampled or transcoded.

**Turn-taking.**
- **End of turn:** the STT marks the end of a phrase (`speech_final`, after 192 ms of silence). The server then waits a further `TURN_END_GRACE_MS` (500 ms) in case the caller carries on. `UtteranceEnd` (1 s after the last word) ends the turn immediately.
- **Text to Gemini:** only complete final transcripts are sent.
- **Streaming:** Gemini's reply streams sentence by sentence into ElevenLabs, and the audio is forwarded to the phone chunk by chunk.
- **Greeting:** it can't be interrupted, so the callee's "hello?" on pickup doesn't cut it off.
- **Barge-in:** after the greeting, real speech over the character sends `clearAudio`, cancels Gemini and ElevenLabs, and keeps in history only what the caller heard.
- **Idle:** after 20 s of silence the character nudges the caller. After another 20 s it says goodbye and hangs up.

## 7. Configuration reference

| Setting | Where | Default | Purpose |
|---|---|---|---|
| `GEMINI_MODEL` | `wrangler.jsonc` vars | `gemini-3.1-flash-lite` | Fastest model measured on 2026-12-22 |
| `CHARACTER_PROFANITY` | vars | `full` | `full` is the unfiltered Churuli character; `clean` turns off swearing |
| `DASHBOARD_TOKEN` | secret (optional) | — | Dashboard password; when unset, anyone with the URL can call and hear recordings |
| `RECORD_CALLS` | secret (optional) | `true` | Record each answered call (listed on the Recordings page) |
| `ELEVENLABS_MODEL_ID` | secret (optional) | `eleven_v4_turbo` | Malayalam-capable TTS model |
| `TURN_END_GRACE_MS` | secret (optional) | `350` | Raise to about 800 if he cuts you off mid-sentence |
| `BARGE_IN_MIN_CHARS` | secret (optional) | `3` | Raise if he keeps stopping himself (speakerphone echo) |
| `LOG_CONVERSATION` | secret (optional) | `false` | `true` logs transcripts and replies |

`.env.example` lists every optional setting.

## 8. Limits and cost on Cloudflare

From the Cloudflare docs, 2026-12-22:
- **Durable Objects on the Free plan:** SQLite-backed objects only (configured that way). 100,000 requests a day, with incoming WebSocket messages billed at 20 to 1. 13,000 GB-s of duration a day. One 10-minute call is about 1,500 billed requests and 75 GB-s, so the free allowance covers many test calls.
- **Free plan subrequest limit:** 50 outbound requests per invocation. Each reply makes about one Gemini request plus one ElevenLabs request per sentence. **It's unverified whether a long call can hit this limit on the Free plan.** If long calls fail midway with subrequest errors in `npm run logs`, the Workers Paid plan ($5/month) raises the limit to 10,000.
- **Call length:** a Durable Object stays alive while its sockets and timers are active, but each operation is protected from eviction for at most 15 minutes. `CALL_TIME_LIMIT_SEC` (600 s) keeps calls under that.
- **Deploying cuts live calls:** deploying new code disconnects any call in progress.

## 9. Pre-flight check and tests

```bash
npm run check:apis   # real Plivo, Gemini, ElevenLabs and a TTS→STT round trip, run from Node with .env
npm test             # offline unit tests
npm run typecheck
```

## 10. Troubleshooting

| Symptom | Fix |
|---|---|
| Dashboard says "Wrong access password" | Enter the same value as `DASHBOARD_TOKEN`, then re-run `npm run secrets` if you changed it. |
| `/health` returns `misconfigured` | A required secret is missing. Run `npm run secrets`, then check the message. |
| `402 insufficient_credit` or hangup cause 1010 | Top up your Plivo credit. |
| `400 … compliance application is not in 'accepted' status` | Your Indian caller ID's KYC isn't approved yet. |
| Phone rings, then silence or an immediate hangup | Check `npm run logs` for `Invalid Plivo signature`. It means `PLIVO_AUTH_TOKEN` is wrong, or `PUBLIC_BASE_URL` was set on the deployed Worker; remove it with `npx wrangler secret delete PUBLIC_BASE_URL`. |
| `STT upgrade refused 401` | Wrong Plivo Auth ID or token. |
| `Gemini failed kind=rate_limited` or 503 | The model is overloaded or the quota is used up. Try another `GEMINI_MODEL` in `wrangler.jsonc`. |
| `finishReason=PROHIBITED_CONTENT` | Google's fixed filter blocked that line; the character asks the caller to repeat. |
| `ElevenLabs 401 / 402 / 404` | Bad key, out of credits, or wrong `ELEVENLABS_VOICE_ID`. |
| He replies before you've finished speaking | Raise `TURN_END_GRACE_MS`. |
| He keeps stopping mid-sentence | Use the handset instead of speakerphone, or raise `BARGE_IN_MIN_CHARS`. |

## 11. Project layout

```
public/index.html        dashboard (phone number + Call now), deployed to Cloudflare Pages
public/recordings.html   recorded calls with playback
public/common.js, style.css  shared by both pages (WORKER_URL lives in common.js)
wrangler.jsonc           Worker, Durable Object, vars (incl. DASHBOARD_URL for CORS)
src/
  index.ts               Worker routes: /api/call, /api/recordings, Plivo webhooks, /ws → Durable Object, /health
  callSessionDO.ts       Durable Object: one per call
  config.ts              env → validated config (lazy, per isolate)
  character.ts           characters (currently Thangan Chettan): system prompt, film/clean modes, SIGNATURE_LINES
  logger.ts              structured JSON logs
  call/
    session.ts           turn-taking state machine, LLM→TTS pipeline, barge-in, metrics
    plivoStream.ts       Plivo media protocol (start/media/playAudio/checkpoint/clearAudio)
  services/
    plivo.ts             Call API, hangup, Stream XML, signature V3 (HTTP + WebSocket)
    stt.ts               Plivo STT realtime client
    gemini.ts            streamed replies + sentence splitter
    elevenlabs.ts        streaming TTS (ulaw_8000)
  platform/socket.ts     WebSocket adapters (Workers fetch-upgrade, standard sockets)
  util/                  phone validation, async queue, abort signals
scripts/
  check-apis.ts          real-API preflight (Node)
  push-secrets.mjs       .env → Worker secrets
  nodeSocket.ts          `ws` socket adapter for Node scripts
test/unit.test.ts        offline unit tests
```
