# Self-hosted voice

Sprint 1 of the voice plan: voice calls, the voice preview and dictation with no xAI or OpenAI key.

**Status:** the Bot HQ side is built (VC-03 server side, VC-04, VC-05, VC-06, VC-08). Still to do: run LiveKit and the speech servers (VC-01), write the voice worker (VC-02), and benchmark CPU against GPU (VC-07).

```
 Browser ──WebRTC──► LiveKit server ◄──── voice worker (LiveKit Agents: Silero VAD, faster-whisper, Kokoro)
    │                                          │  GET  /api/voice-agent/<call>/config
    │ /api/voice/session (room token)          │  POST /api/voice-agent/<call>/tool
    └──────────────► Bot HQ ◄──────────────────┘
                        │  /api/voice/preview → Kokoro         (LOCAL_TTS_URL)
                        └  /api/voice/stt     → faster-whisper (LOCAL_STT_URL)
```

## Settings

| Variable | Needed for | Example |
| --- | --- | --- |
| `LIVEKIT_URL` | calls | `wss://voice.example.com` (what the browser connects to) |
| `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | calls | the key pair from the LiveKit server's config |
| `LIVEKIT_AGENT_NAME` | calls | `bothq-voice` (default); the worker registers under this name |
| `LOCAL_TTS_URL` | voice preview | `http://127.0.0.1:8880/v1` (Kokoro-FastAPI) |
| `LOCAL_TTS_MODEL` | | `kokoro` (default) |
| `LOCAL_STT_URL` | dictation | `http://127.0.0.1:8000/v1` (Speaches or another faster-whisper server) |
| `LOCAL_STT_MODEL` | | `deepdml/faster-whisper-large-v3-turbo-ct2` (default) |
| `LOCAL_TTS_KEY`, `LOCAL_STT_KEY` | | only if a speech server sits behind a key |
| `VOICE_PROVIDER` | | `local` to use only the self-hosted stack; `auto` (default) tries it first when set up, then xAI, then OpenAI |

Each part works on its own. With only `LOCAL_STT_URL` set, dictation is local and calls use whatever else is set up.

## Voices

Bots keep the voice names they have (Luna, Rex, Eve…). Each name is spoken by a Kokoro voice of the same gender (`KOKORO_BY_NAME` in `server/src/voice-local.ts`). For Spanish, French, Hindi, Italian, Japanese, Brazilian Portuguese and Chinese, a Kokoro voice of that language is used. Kokoro has no Arabic, Bengali, German, Indonesian, Korean, Russian, Turkish or Vietnamese voice: calls in those languages are understood (Whisper) but answered in an English voice.

## How a call runs

1. The browser asks `/api/voice/session`. Bot HQ creates the call, writes its "started" row, and returns a LiveKit token for room `voice-<callId>` (`provider: "local"`). The token also dispatches the worker into the room, with metadata `{"callId", "botId", "token"}`.
2. The browser joins the room and publishes the mic. The call shows as live when the worker joins.
3. The worker gets the call's setup: `GET /api/voice-agent/<callId>/config` with `Authorization: Bearer <token>`. The answer has `instructions`, `tools`, `voice` (a Kokoro id), `speed`, `language`, `subject`, `botName`, `userName` and `sampleRate`.
4. The worker runs the tools through `POST /api/voice-agent/<callId>/tool` with `{"name", "args"}`. The answer is `{"output", "taskSeq"?}`, the same as the browser's realtime calls.
5. The call ends when the browser calls `/api/voice/end`, as today. After that the token stops working.

## What the worker must do (VC-02)

- Register with LiveKit as `LIVEKIT_AGENT_NAME` and read the dispatch metadata.
- Use the config's `instructions` as the system prompt and `tools` as its function tools. The text model is the bot's normal one: 9Router (`hq-smart`) or the free model.
- Listen with Silero VAD and faster-whisper (`language` unless it is `auto`). Speak with Kokoro (`voice`, `speed`). Allow interruptions.
- Publish captions (LiveKit Agents does this on `lk.transcription`) and the `lk.agent.state` attribute. The browser shows both.
- If `subject` is set, add it as a user message once: `[Record reference] <subject>`, followed by the same note the realtime call adds (web/src/voice/call.ts, `sendSubject`).
- **After `send_task`** returns a `taskSeq`, send the browser `{"seq": <taskSeq>, "request": "<request>"}` as text on topic `bothq.task`. The browser watches the bot finish, as it does today.
- **On text from the browser on topic `bothq.note`** (a `[work_landed]` note), add it as a user message and reply when the caller is not speaking.
- On `end_the_call`, say goodbye and then leave the room. The browser ends the call when the worker leaves.

## Testing

- `server/test/voice-local.test.ts`: the token, voice names, preview, dictation and worker routes, against stand-in speech servers.
- `tests/voice-call.mjs`: a real call in headless Chrome, with a recorded question as the mic. It works with every provider, and exits 1 if the call never goes live or the bot never answers:
  `BASE=https://<server> E2E_SESSION=<cookie> VOICE_WAV=tests/ask-weather.wav node tests/voice-call.mjs <outDir> <throwawayBotId>`.
  It needs the whole stack (LiveKit and the worker) to pass for a self-hosted call. Running it in CI comes after VC-01 and VC-02.
