# Self-hosted voice

Sprint 1 of the voice plan: voice calls, the voice preview and dictation with no xAI or OpenAI key.

**Status:** everything is built. LiveKit, the speech server and the voice worker (`agents/voice-worker`) run on herb as services. A test call on herb got through dispatch, the worker, VAD and Whisper; the bot's reply needs a working text model (see "Text model" below). A call from a browser outside herb needs `LIVEKIT_PROXY_TARGET` on production (this PR) to be tested.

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
| `LIVEKIT_URL` | calls | `wss://hq.example.com/livekit` (what the browser connects to) |
| `LIVEKIT_PROXY_TARGET` | calls | `http://127.0.0.1:7880`: Bot HQ passes `/livekit` (signaling only) to a LiveKit on loopback |
| `VOICE_BRIDGE_TARGET` | calls, where browsers can't reach LiveKit over UDP | `http://127.0.0.1:8898`: the voice bridge |
| `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | calls | the key pair from the LiveKit server's config |
| `LIVEKIT_AGENT_NAME` | calls | `bothq-voice` (default); the worker registers under this name |
| `LOCAL_TTS_URL` | voice preview | `http://127.0.0.1:8880/v1` (Kokoro-FastAPI) |
| `LOCAL_TTS_MODEL` | | `kokoro` (default) |
| `LOCAL_STT_URL` | dictation | `http://127.0.0.1:8000/v1` (Speaches or another faster-whisper server) |
| `LOCAL_STT_MODEL` | | `small` (default; see the CPU numbers below) |
| `LOCAL_TTS_KEY`, `LOCAL_STT_KEY` | | only if a speech server sits behind a key |
| `VOICE_PROVIDER` | | `local` to use only the self-hosted stack; `auto` (default) tries it first when set up, then xAI, then OpenAI; `xai-first` puts xAI (paid) before it for calls only, so dictation and voice previews stay on this stack; `xai` or `openai` uses only that one, for all three |

Each bot can also be put on one engine (its panel → Voice chat → Engine): **Automatic** follows `VOICE_PROVIDER`, **Grok voice** uses only xAI (paid from the xAI API account, not a SuperGrok plan), and **Ollama voice** uses only this stack for listening and speaking. Its answers come from Bot HQ's free model: Ollama Cloud first, then that model's configured backups (or the worker's own `LLM_URL`, if set).

**When the self-hosted voice is not heard.** On Automatic with `VOICE_PROVIDER` unset (`auto`), a call that doesn't connect within 12 seconds, or whose bot says nothing for 15 seconds after it joined, goes on with the next provider that is set up (xAI, then OpenAI) as the same call, and the call bar names it. A bot put on Ollama voice never moves to a paid one.

Each part works on its own. With only `LOCAL_STT_URL` set, dictation is local and calls use whatever else is set up.

## Running it on a Zo (herb)

A Zo has no spare public port, so LiveKit listens on loopback and Bot HQ carries its signaling at `/livekit`. Its audio needs UDP, which a Zo's tunnels don't carry, and in tests from outside none of a browser's packets reached LiveKit's UDP port. So the sound goes over a WebSocket on Bot HQ's own address too: `/voice-audio` leads to the voice bridge (`bridge.py`, `VOICE_BRIDGE_TARGET`), which joins the LiveKit room for the browser. Without `VOICE_BRIDGE_TARGET` the browser joins the room itself over WebRTC, for a server with a public UDP port.

| Part | Where | Service |
| --- | --- | --- |
| LiveKit 1.13 | `/opt/livekit` (`livekit.yaml`; keys in `/etc/livekit/keys.yaml`) | `livekit` |
| Speech server (Whisper + Kokoro) | `/opt/bothq-voice/src/agents/voice-worker`, `127.0.0.1:8890` | `bothq-speech` |
| Voice worker | same folder | `bothq-voice-worker` |
| Voice bridge | same folder (`start.sh bridge`), `127.0.0.1:8898` | `bothq-voice-bridge` |

Their settings are in `/etc/bothq-voice/env` (root only). To turn it on for production, add to Bot HQ's `.env`: `LIVEKIT_URL=wss://hq.5thdimentionagents.dev/livekit`, `LIVEKIT_PROXY_TARGET=http://127.0.0.1:7880`, `VOICE_BRIDGE_TARGET=http://127.0.0.1:8898`, the key pair, `LOCAL_TTS_URL` and `LOCAL_STT_URL` (`http://127.0.0.1:8890/v1`), and point the worker's `BOTHQ_URL` at `http://127.0.0.1:8797`. With LiveKit set, calls go self-hosted first (`VOICE_PROVIDER=xai-first` puts xAI first for calls).

Chromium on a Zo can't make WebRTC calls (the sandbox has no netlink, so it finds no network interface), so `tests/voice-call.mjs` must run from outside the Zo.

## CPU numbers (VC-07)

herb: 4 shared cores, about half busy with other services. `agents/voice-worker/bench.py`, median of 3 runs.

| | Model | Time | |
| --- | --- | --- | --- |
| Hear a 5 s question | Whisper tiny.en | 1.0 s | |
| | Whisper base.en | 1.1 s | used for calls (`base`, multilingual) |
| | Whisper small.en | 2.7 s | used for dictation (`small`) |
| | Whisper distil-small.en | 2.0 s | |
| | Whisper large-v3-turbo | 14.6 s | too slow without a GPU |
| Speak 3 s of reply | Kokoro fp32 | 2.5 s | the default |
| | Kokoro int8 | 2.9 s | slower on x86, despite the name |

A turn takes roughly: end of speech 0.5 s, Whisper 1 s, the text model's first sentence, then Kokoro about 1.5 s for it. Kokoro runs at about real time here, so a long answer can catch up with itself; replies are spoken a sentence at a time. In the test call the caption of the caller's question arrived about 3 s after they stopped talking. Faster options when needed: a dedicated CPU box, Piper (much faster, plainer voice), or a GPU.

## Text model

The worker thinks with Bot HQ's free model (FREE_MODEL on Ollama Cloud), through `/api/voice-agent/<call>/llm` with the call's token, so no key reaches the worker. `LLM_URL`/`LLM_MODEL`/`LLM_KEY_FILE` point it elsewhere (9Router's `hq-smart`, for one). On 2026-12-07 all three 9Router combos on herb answered "No active credentials for provider" (cloudflare-ai, vertex).

## Voices

Bots keep the voice names they have (Luna, Rex, Eve…). Each name is spoken by a Kokoro voice of the same gender (`KOKORO_BY_NAME` in `server/src/voice-local.ts`). For Spanish, French, Hindi, Italian, Japanese, Brazilian Portuguese and Chinese, a Kokoro voice of that language is used. Kokoro has no Arabic, Bengali, German, Indonesian, Korean, Russian, Turkish or Vietnamese voice: calls in those languages are understood (Whisper) but answered in an English voice.

## How a call runs

1. The browser asks `/api/voice/session`. Bot HQ creates the call, writes its "started" row, and returns a LiveKit token for room `voice-<callId>` (`provider: "local"`). The token also dispatches the worker into the room, with metadata `{"callId", "botId", "token"}`.
2. The browser joins the room and publishes the mic. The call shows as live when the worker joins.
3. The worker gets the call's setup: `GET /api/voice-agent/<callId>/config` with `Authorization: Bearer <token>`. The answer has `instructions`, `tools`, `voice` (a Kokoro id), `speed`, `language`, `subject`, `botName`, `userName` and `sampleRate`.
4. The worker runs the tools through `POST /api/voice-agent/<callId>/tool` with `{"name", "args"}`. The answer is `{"output", "taskSeq"?}`, the same as the browser's realtime calls.
5. The call ends when the browser calls `/api/voice/end`, as today. After that the token stops working. Open calls are kept in the database (`voice_calls`), so a Bot HQ restart in the middle of a call does not end it.

## What the worker must do (VC-02)

- Register with LiveKit as `LIVEKIT_AGENT_NAME` and read the dispatch metadata.
- Use the config's `instructions` as the system prompt and `tools` as its function tools. The text model is the bot's normal one: 9Router (`hq-smart`) or the free model.
- Listen with Silero VAD and faster-whisper (`language` unless it is `auto`). Speak with Kokoro (`voice`, `speed`). Allow interruptions.
- Publish captions (LiveKit Agents does this on `lk.transcription`) and the `lk.agent.state` attribute. The browser shows both.
- If `subject` is set, add it as a user message once: `[Record reference] <subject>`, followed by the same note the realtime call adds (web/src/voice/call.ts, `sendSubject`).
- **After `send_task`** returns a `taskSeq`, send the browser `{"seq": <taskSeq>, "request": "<request>"}` as text on topic `bothq.task`. When that hand-off's own turn ends, Bot HQ sends the browser a `voice-landed` event with the result, and the browser passes it on as a `bothq.note`. The result is also kept on the call, so a browser whose event stream was reconnecting asks `GET /api/voice/landed` for any it missed.
- **On text from the browser on topic `bothq.note`** (a `[work_landed]` note), add it as a user message and reply when the caller is not speaking.
- On `end_the_call`, say goodbye and then leave the room. The browser ends the call when the worker leaves.

## Testing

- `server/test/voice-local.test.ts`: the token, voice names, preview, dictation and worker routes, against stand-in speech servers.
- `tests/voice-call.mjs`: a real call in headless Chrome, with a recorded question as the mic. It works with every provider, and exits 1 if the call never goes live or the bot never answers:
  `BASE=https://<server> E2E_SESSION=<cookie> VOICE_WAV=tests/ask-weather.wav node tests/voice-call.mjs <outDir> <throwawayBotId>`.
  It needs the whole stack (LiveKit and the worker) to pass for a self-hosted call. Running it in CI comes after VC-01 and VC-02.
