# Documentation research report

Researched against the official docs on **2026-12-21**, before any code was written. The links point to the pages that were read.

## 1. Selected APIs and versions

| Concern | Choice | Version / ID |
|---|---|---|
| Telephony | Plivo Voice REST API + `<Stream>` XML, bidirectional audio streaming | REST v1, raw `fetch` (SDK `plivo@4.80.0` not needed) |
| Speech-to-text | **Plivo STT "Mayna"** realtime WebSocket | model `mayna-v1`, `language=multi&mayna_languages=ml,en` (falls back to `ml`) |
| LLM | Gemini Developer API via `@google/genai` | `@google/genai@3.12.0`, model `gemini-3.5-flash-lite`, `thinkingLevel: MINIMAL` |
| Text-to-speech | ElevenLabs HTTP streaming TTS | model `eleven_v4_turbo`, `output_format=ulaw_8000`, raw `fetch` |
| Server | Fastify 5 + `@fastify/websocket` 11 (`ws` 8) | Node 22, TypeScript |
| Tunnel | ngrok (the tunnel Plivo's own guides use) | ngrok 3.x |

`@google/generative-ai` is deprecated; support ended on 2025-08-31. `gemini-2.5-flash` is deprecated and `gemini-2.0-flash` has been shut down.

## 2. Endpoints and formats

### Plivo
- **Start a call:** `POST https://api.plivo.com/v1/Account/{auth_id}/Call/`
  - Auth is HTTP Basic (`auth_id:auth_token`) with a JSON body.
  - The body sends `from`, `to`, `answer_url`, `answer_method`, `ring_url`, `hangup_url`, `time_limit` and `ring_timeout`.
  - Plivo replies with `{"message":"call fired","request_uuid":…,"api_id":…}`. **It does not return a CallUUID.** That arrives later in the ring/answer/hangup webhooks, which also carry `RequestUUID`.
  - Docs: https://plivo.com/docs/voice/api/calls
- **Hang up:** `DELETE /v1/Account/{auth_id}/Call/{call_uuid}/`
- **Answer webhook** (form POST with `CallUUID`, `RequestUUID`, `From`, `To`, `CallStatus`, `Direction`, `Event=StartApp`). It returns:
  ```xml
  <Response>
    <Stream bidirectional="true" keepCallAlive="true" contentType="audio/x-mulaw;rate=8000"
            statusCallbackUrl="…/webhooks/plivo/status" extraHeaders="sessionKey=…">wss://…/ws/call/{CallUUID}</Stream>
  </Response>
  ```
  - `keepCallAlive="true"` makes the Stream run exclusively, so the call ends when our socket closes.
  - Set `contentType` explicitly, because the docs disagree on its default.
  - Docs: https://plivo.com/docs/voice-agents/audio-streaming/xml/stream
- **Stream events Plivo sends:**
  - `start` carries `{start:{callId, streamId, tracks, mediaFormat:{encoding, sampleRate}}, extra_headers}`.
  - `media` carries `{media:{track:"inbound", payload:<base64>, chunk, timestamp}}`, about 20 ms (160 bytes) per frame.
  - Also `playedStream{name}`, `clearedAudio` and `dtmf`.
  - No `stop` event is documented. The socket closing is the signal.
  - Docs: https://plivo.com/docs/voice-agents/audio-streaming/concepts/audio-streaming-reference
- **Messages we send:**
  - `{"event":"playAudio","media":{"contentType":"audio/x-mulaw","sampleRate":8000,"payload":…}}`
  - `{"event":"checkpoint","streamId":…,"name":…}`
  - `{"event":"clearAudio","streamId":…}`
  - Limits: 64 KB per message, 16 KB or less of base64 recommended, a playback queue of about 60 s, and the format must match the Stream's `contentType`.
- **Status callbacks:**
  - The hangup webhook carries `CallStatus`, `HangupCause`, `Duration`, `BillDuration` and `TotalCost`.
  - The stream status callback carries `Event` = `started`/`stopped`/`failed` and `StreamID`.
  - Plivo retries and may send duplicates, so callbacks are de-duplicated.
- **Request verification (signature V3):**
  - HTTP webhooks: HMAC-SHA256 (Auth Token key, base64) over `url[?sortedQuery.]` + sorted `name+value` POST params + `.` + nonce. This was verified byte-for-byte against the official SDK.
  - **WebSocket upgrade:** the same HMAC over `canonicalStreamUrl + "." + nonce`. This is the format since 2026-11-23.
  - Validate against the **public tunnel URL**, not localhost.
  - Docs: https://plivo.com/docs/voice/concepts/signature-validation

### Plivo STT (Mayna)
- **Connection:**
  - URL: `wss://api.plivo.com/v1/Account/{auth_id}/STT/Realtime/?model=mayna-v1&language=multi&mayna_languages=ml,en&encoding=mulaw&sample_rate=8000&interim_results=true&endpointing=192&utterance_end_ms=1000&vad_events=true`
  - Auth: `Authorization: Basic …`
- **Send:**
  - Binary audio frames of 20–100 ms, at real-time pace.
  - Control messages `{"type":"KeepAlive"|"Finalize"|"CloseStream"}`. The stream ends after about 10 s with neither audio nor KeepAlive.
- **Receive:**
  - `Results{is_final, speech_final, channel.alternatives[0].transcript}`
  - `SpeechStarted`, `SpeechStopped`, `UtteranceEnd`, `Metadata` and `error`.
- Docs: https://plivo.com/docs/models/speech-to-text/api/realtime

### Gemini
- `ai.models.generateContentStream({ model, contents:[{role:'user'|'model', parts:[{text}]}], config:{ systemInstruction, temperature, maxOutputTokens, thinkingConfig:{thinkingLevel}, abortSignal } })`, then read `chunk.text`.
- Errors come back as `ApiError.status`:
  - `429` is a rate limit or daily quota. Retry it with backoff.
  - `503`/`504` are transient.
- Docs: https://aistudio.google.com/docs/models and https://aistudio.google.com/docs/thinking

### ElevenLabs
- **Request:**
  - `POST https://api.elevenlabs.io/v1/text-to-speech/{voice_id}/stream?output_format=ulaw_8000` with header `xi-api-key`.
  - Body: `{text, model_id, voice_settings, previous_text, language_code?}`.
  - The response is a chunked stream of μ-law bytes.
- **Errors:** `401 invalid_api_key`, `402 insufficient_credits`, `404 voice_not_found`, `429 concurrent_limit_exceeded/rate_limit_exceeded`.
- Docs: https://elevenlabs.io/docs/api-reference/text-to-speech/stream and https://elevenlabs.io/docs/models

## 3. Audio format compatibility

| Leg | Format | Conversion needed |
|---|---|---|
| Plivo → us (callee audio) | μ-law, 8 kHz, mono, 20 ms / 160-byte frames, base64 in JSON | base64-decode only |
| us → Plivo STT | raw μ-law 8 kHz binary frames (`encoding=mulaw&sample_rate=8000`) | **none**: bytes are forwarded as-is |
| ElevenLabs → us | `ulaw_8000`: raw μ-law 8 kHz mono | none |
| us → Plivo (playback) | `playAudio` with `audio/x-mulaw`, 8000, base64 | base64-encode only |

The whole pipeline stays in G.711 μ-law at 8 kHz, which is the telephone network's native format. Nothing is resampled or transcoded, so no quality is lost and no CPU is spent on it. μ-law uses one byte per sample, so a chunk can be split at any byte without corrupting audio.

## 4. STT provider comparison and choice

| | Malayalam streaming | Malayalam + English mix | Takes 8 kHz μ-law directly | Price |
|---|---|---|---|---|
| **Plivo Mayna** | ✅ `ml` | ✅ `multi` (up to 4 languages) | ✅ | $0.09 per hour of connected time |
| Deepgram Nova-3 | ✅ `ml` (monolingual only, added 2026-11-16) | ❌ `ml` is not in `multi` | ✅ | $0.0048/min, $200 free credit |
| Sarvam `saaras:v4` | ✅ `ml-IN` | ✅ `codemix` | ✅ (base64 in JSON) | ₹0.49/min, ₹100 free credit |
| AssemblyAI | ❌ | — | — | — |

**Selected: Plivo Mayna.**
- It is the only option with live Malayalam code-switching that also takes our exact audio format.
- It uses the same credentials and account as telephony, and it is the cheapest.
- Plivo reports a Malayalam WER of 12.6% on Vistaar.
- Its message schema matches Deepgram's, so switching to Deepgram later only touches `src/services/stt.ts`.
- **Fallback:** Sarvam realtime.

## 5. Limitations and integration risks

1. **Mayna launched on 2026-12-17.** The docs only show `hi,en` as a code-switching example, so `ml,en` is unproven. The client falls back to `language=ml` if `multi` is refused.
2. **ElevenLabs Malayalam needs a v3 or v4 model.** `eleven_flash_v2_5`, `eleven_turbo_v2_5` and `eleven_multilingual_v2` do **not** support Malayalam.
   - That `eleven_v4_turbo` accepts `language_code: "ml"` is not explicitly documented. We leave it unset (auto-detect) by default.
3. **ElevenLabs Free plan:** Voice Library voices cannot be used via the API, and there is no commercial licence. Starter or above is needed for a licensed voice.
4. **Gemini free-tier RPM/RPD limits are not published.** They are shown per project in AI Studio. A 429 triggers one retry, then an in-character "say that again" line.
5. **Plivo trial accounts** can only call verified sandbox numbers.
   - Calling +91 numbers needs India enabled in Geo Permissions (otherwise you get a 403).
   - Using an Indian caller ID needs an India-region account with a KYC-approved rented number.
   - Answered calls are billed per minute.
   - Running out of credit shows up as hangup cause `1010` ("Out Of Credits"). The REST error for it is not documented, so we classify it by message.
6. **Signature format changed on 2026-11-23.** Plivo now signs the full canonical `wss://` URL, so signatures must be validated against the public tunnel URL.
7. Free ngrok domains rotate on every restart, so update `PUBLIC_BASE_URL` each time (or use a reserved ngrok domain).
