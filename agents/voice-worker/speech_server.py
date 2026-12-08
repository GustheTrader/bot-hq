"""Bot HQ speech server (VC-01): faster-whisper and Kokoro on the CPU, behind OpenAI's audio routes.

    POST /v1/audio/transcriptions   multipart: file, model?, language?, prompt?    -> {"text": "..."}
    POST /v1/audio/speech           json: input, voice, speed?, response_format?   -> audio (pcm streams as it is made)
    GET  /health

Bot HQ's voice preview and dictation (LOCAL_TTS_URL / LOCAL_STT_URL) and the voice worker all use it.
Settings (environment):
    SPEECH_HOST / SPEECH_PORT       127.0.0.1 / 8890
    STT_MODEL                       the default Whisper model (a faster-whisper size or a CTranslate2 repo): small
    STT_THREADS                     CPU threads for Whisper: 4
    KOKORO_DIR / KOKORO_MODEL       where Kokoro is (fetch-models.sh): ./models, kokoro-v1.0.onnx (fp32: faster than the
                                    int8 file on an x86 CPU, 2.5 s against 2.9 s for 3 s of speech in VC-07)
    SPEECH_KEY                      if set, every request needs "Authorization: Bearer <key>"
"""
from __future__ import annotations

import asyncio
import io
import logging
import os
import re
import threading
import time

import numpy as np
import soundfile as sf
from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, Response, StreamingResponse
from pydantic import BaseModel

log = logging.getLogger("bothq-speech")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

HERE = os.path.dirname(os.path.abspath(__file__))
STT_DEFAULT = os.environ.get("STT_MODEL", "small")
STT_THREADS = int(os.environ.get("STT_THREADS", "4"))
KOKORO_DIR = os.environ.get("KOKORO_DIR", os.path.join(HERE, "models"))
KOKORO_MODEL = os.environ.get("KOKORO_MODEL", "kokoro-v1.0.onnx")
KEY = os.environ.get("SPEECH_KEY", "")
RATE = 24000  # Kokoro's sample rate

# Bot HQ sends the model it was set up with (LOCAL_STT_MODEL). These names mean "the server's default".
DEFAULT_NAMES = {"", "whisper-1", "default", "gpt-4o-transcribe", "gpt-4o-mini-transcribe"}

# Kokoro voice id prefix -> espeak language for its phonemes.
LANG_BY_PREFIX = {"a": "en-us", "b": "en-gb", "e": "es", "f": "fr-fr", "h": "hi", "i": "it", "j": "ja", "p": "pt-br", "z": "cmn"}


def check_key(request: Request) -> None:
    if KEY and request.headers.get("authorization", "") != f"Bearer {KEY}":
        raise HTTPException(401, "bad key")


app = FastAPI(title="Bot HQ speech", dependencies=[Depends(check_key)])

# ---- Whisper -------------------------------------------------------------------------------------------------

_whisper: dict[str, object] = {}
_whisper_lock = threading.Lock()  # one transcription at a time: the CPU is shared, and queueing beats thrashing


def whisper(name: str):
    from faster_whisper import WhisperModel

    name = STT_DEFAULT if name in DEFAULT_NAMES else name
    if name not in _whisper:
        if len(_whisper) >= 2:  # keep at most two models in memory
            _whisper.pop(next(iter(_whisper)))
        t = time.time()
        _whisper[name] = WhisperModel(name, device="cpu", compute_type="int8", cpu_threads=STT_THREADS)
        log.info("loaded whisper %s in %.1fs", name, time.time() - t)
    return _whisper[name]


def decode(data: bytes) -> np.ndarray:
    """Any audio file (wav, webm/opus from the browser, mp3...) to 16 kHz mono float32, as Whisper wants it.
    Done here rather than by faster-whisper, whose decoder passes an argument recent PyAV versions dropped."""
    import av

    out = []
    with av.open(io.BytesIO(data), mode="r") as c:
        rs = av.audio.resampler.AudioResampler(format="s16", layout="mono", rate=16000)
        for frame in c.decode(audio=0):
            out.extend(f.to_ndarray() for f in rs.resample(frame))
        out.extend(f.to_ndarray() for f in rs.resample(None))
    if not out:
        return np.zeros(0, dtype=np.float32)
    return np.concatenate(out, axis=1).reshape(-1).astype(np.float32) / 32768.0


def transcribe(data: bytes, model: str, language: str | None, prompt: str | None) -> dict:
    audio = decode(data)
    with _whisper_lock:
        m = whisper(model)
        t = time.time()
        segments, info = m.transcribe(
            audio,
            language=language or None,
            initial_prompt=prompt or None,
            beam_size=1,  # greedy: much faster on a CPU, and close enough for speech
            vad_filter=True,
            condition_on_previous_text=False,
        )
        text = "".join(s.text for s in segments).strip()
        took = time.time() - t
    log.info("stt %s: %.2fs audio in %.2fs (%s)", model or STT_DEFAULT, info.duration, took, info.language)
    return {"text": text, "language": info.language, "duration": info.duration}


@app.post("/v1/audio/transcriptions")
async def transcriptions(
    file: UploadFile = File(...),
    model: str = Form(""),
    language: str = Form(""),
    prompt: str = Form(""),
    response_format: str = Form("json"),
):
    data = await file.read()
    if not data:
        raise HTTPException(400, "empty file")
    lang = language.split("-")[0].lower() if language and language != "auto" else None
    out = await asyncio.to_thread(transcribe, data, model, lang, prompt)
    if response_format == "text":
        return Response(out["text"], media_type="text/plain")
    if response_format == "verbose_json":
        return out
    return {"text": out["text"]}


# ---- Kokoro --------------------------------------------------------------------------------------------------

_kokoro = None
_kokoro_lock = threading.Lock()


def kokoro():
    global _kokoro
    if _kokoro is None:
        from kokoro_onnx import Kokoro

        t = time.time()
        _kokoro = Kokoro(os.path.join(KOKORO_DIR, KOKORO_MODEL), os.path.join(KOKORO_DIR, "voices-v1.0.bin"))
        log.info("loaded kokoro in %.1fs", time.time() - t)
    return _kokoro


class SpeechIn(BaseModel):
    input: str
    voice: str = "af_heart"
    speed: float = 1.0
    response_format: str = "mp3"
    model: str = "kokoro"


def pcm16(samples: np.ndarray) -> bytes:
    return (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2").tobytes()


def voice_of(k, voice: str) -> str:
    return voice if voice in k.get_voices() else "af_heart"


_SENTENCE = re.compile(r"(?<=[.!?;:])\s+|\n+")


def sentences(text: str, min_len: int = 40) -> list[str]:
    """Split at sentence ends, joining short pieces so each one is worth a model call."""
    out: list[str] = []
    for piece in (p.strip() for p in _SENTENCE.split(text)):
        if not piece:
            continue
        if out and len(out[-1]) < min_len:
            out[-1] = f"{out[-1]} {piece}"
        else:
            out.append(piece)
    return out or [text]


def say(k, text: str, voice: str, speed: float, lang: str):
    with _kokoro_lock:  # one at a time: the CPU is shared
        return k.create(text, voice=voice, speed=speed, lang=lang)


@app.post("/v1/audio/speech")
async def speech(body: SpeechIn):
    text = body.input.strip()
    if not text:
        raise HTTPException(400, "empty input")
    k = await asyncio.to_thread(kokoro)
    voice = voice_of(k, body.voice)
    lang = LANG_BY_PREFIX.get(voice[0], "en-us")
    speed = min(max(body.speed, 0.5), 2.0)

    if body.response_format == "pcm":
        # Speak it a sentence at a time and send each one as soon as it is ready, so the caller hears the start while
        # the rest is made (Kokoro's own stream only yields once the whole text is phonemized).
        async def gen():
            t, first = time.time(), None
            for part in sentences(text):
                samples, _rate = await asyncio.to_thread(say, k, part, voice, speed, lang)
                if first is None:
                    first = time.time() - t
                yield pcm16(samples)
            log.info("tts %s %d chars: first audio %.2fs, all %.2fs", voice, len(text), first or 0, time.time() - t)

        return StreamingResponse(gen(), media_type="audio/pcm", headers={"X-Sample-Rate": str(RATE)})

    def whole():
        samples, rate = say(k, text, voice, speed, lang)
        buf = io.BytesIO()
        fmt = {"wav": "WAV", "flac": "FLAC", "mp3": "MP3", "opus": "OGG"}.get(body.response_format, "MP3")
        sf.write(buf, samples, rate, format=fmt, **({"subtype": "OPUS"} if fmt == "OGG" else {}))
        return buf.getvalue(), fmt

    data, fmt = await asyncio.to_thread(whole)
    media = {"WAV": "audio/wav", "FLAC": "audio/flac", "MP3": "audio/mpeg", "OGG": "audio/ogg"}[fmt]
    return Response(data, media_type=media)


@app.get("/v1/models")
async def models():
    return {"data": [{"id": "kokoro", "object": "model"}, {"id": STT_DEFAULT, "object": "model"}]}


@app.get("/health")
async def health():
    return JSONResponse({"ok": True, "whisper": list(_whisper), "kokoro": _kokoro is not None})


if __name__ == "__main__":
    import uvicorn

    if os.environ.get("SPEECH_WARM", "1") == "1":
        whisper(STT_DEFAULT)
        kokoro()
    uvicorn.run(app, host=os.environ.get("SPEECH_HOST", "127.0.0.1"), port=int(os.environ.get("SPEECH_PORT", "8890")), log_level="warning")
