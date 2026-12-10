# Voice worker and speech server

The self-hosted half of Bot HQ voice calls (sprint 1: VC-01, VC-02, VC-07). See `docs/VOICE-LOCAL.md` for how a call runs.

- `speech_server.py`: faster-whisper and Kokoro on the CPU, behind OpenAI's `/v1/audio/transcriptions` and `/v1/audio/speech`. Bot HQ's voice preview and dictation use it, and so does the worker.
- `worker.py`: the voice agent (LiveKit Agents 1.9). It joins each call's room when Bot HQ dispatches it, gets the call's setup and runs its tools through Bot HQ, and talks through Silero VAD, Whisper, the text model and Kokoro.
- `bench.py`: the CPU numbers (VC-07).

## Install

```sh
uv venv --python 3.12 .venv && VIRTUAL_ENV=.venv uv pip install -r requirements.txt
./fetch-models.sh                        # Kokoro, about 340 MB; Whisper models download on first use
./start.sh speech                        # 127.0.0.1:8890
./start.sh worker                        # registers with LiveKit as bothq-voice
```

`start.sh` reads its settings from `/etc/bothq-voice/env` (or `$VOICE_ENV`):

```sh
LIVEKIT_URL=ws://127.0.0.1:7880
LIVEKIT_API_KEY=...
LIVEKIT_API_SECRET=...
BOTHQ_URL=http://127.0.0.1:8797
SPEECH_URL=http://127.0.0.1:8890/v1
STT_MODEL=base                           # the worker's Whisper model; also the speech server's default
```

Optional: `SPEECH_KEY` (a bearer key for the speech server), `KOKORO_MODEL`, `STT_THREADS`, `VOICE_MAX_CALLS` (2), `VOICE_WORKER_PORT` (8899), and `LLM_URL`/`LLM_MODEL`/`LLM_KEY_FILE` to use a text model other than Bot HQ's free one.
