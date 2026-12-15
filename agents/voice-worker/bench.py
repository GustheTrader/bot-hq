"""VC-07: how fast the self-hosted voice stack is on this machine's CPU.

Measures, through the running speech server (so it counts HTTP and model time, as a call does):
  - Kokoro: time to the first audio and the whole reply, for a short and a long answer;
  - Whisper: seconds to transcribe a ~7 s question with each model, and what it heard;
  - the text model (9Router): time to the first token, for each model named.
Usage: python bench.py [--stt small,base.en,...] [--llm hq-free,hq-smart] [--runs 3]
"""
from __future__ import annotations

import argparse
import io
import json
import os
import statistics
import time
import urllib.request
import wave

SPEECH = os.environ.get("SPEECH_URL", "http://127.0.0.1:8890/v1").rstrip("/")
LLM_URL = os.environ.get("LLM_URL", os.environ.get("NINEROUTER_URL", "http://127.0.0.1:20128").rstrip("/") + "/v1")
KEY_FILE = os.environ.get("LLM_KEY_FILE", os.environ.get("NINEROUTER_KEY_FILE", ""))

QUESTION = "Hey, can you check my calendar for tomorrow afternoon and tell me if I'm free around three?"
SHORT = "Sure, I'm on it. One moment while I check your calendar."
LONG = ("You have two things tomorrow afternoon. A call with the design team at one thirty, which should take about "
        "half an hour, and a dentist appointment at four. So yes, you're free at three, with about an hour either side.")


def post(url: str, body: bytes, headers: dict, stream: bool = False):
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    return urllib.request.urlopen(req, timeout=300)


def tts(text: str, fmt: str = "pcm") -> tuple[float, float, bytes]:
    t = time.time()
    r = post(f"{SPEECH}/audio/speech", json.dumps({"input": text, "voice": "af_heart", "response_format": fmt}).encode(), {"Content-Type": "application/json"})
    first, chunks = None, []
    while True:
        c = r.read(4096)
        if not c:
            break
        if first is None:
            first = time.time() - t
        chunks.append(c)
    return first or 0.0, time.time() - t, b"".join(chunks)


def wav_of(pcm: bytes, rate: int = 24000) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate); w.writeframes(pcm)
    return buf.getvalue()


def stt(wav: bytes, model: str) -> tuple[float, str]:
    boundary = "----bothqbench"
    parts = [f'--{boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n{model}\r\n',
             f'--{boundary}\r\nContent-Disposition: form-data; name="language"\r\n\r\nen\r\n',
             f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="q.wav"\r\nContent-Type: audio/wav\r\n\r\n']
    body = "".join(parts).encode() + wav + f"\r\n--{boundary}--\r\n".encode()
    t = time.time()
    r = post(f"{SPEECH}/audio/transcriptions", body, {"Content-Type": f"multipart/form-data; boundary={boundary}"})
    text = json.loads(r.read())["text"]
    return time.time() - t, text


def llm_first_token(model: str) -> tuple[float, float]:
    key = open(KEY_FILE).read().strip() if KEY_FILE and os.path.exists(KEY_FILE) else "none"
    body = json.dumps({"model": model, "stream": True, "max_tokens": 60, "messages": [
        {"role": "system", "content": "You are a voice assistant. Answer in one short spoken sentence."},
        {"role": "user", "content": QUESTION}]}).encode()
    t = time.time()
    r = post(f"{LLM_URL}/chat/completions", body, {"Content-Type": "application/json", "Authorization": f"Bearer {key}"})
    first = None
    for line in r:
        line = line.decode().strip()
        if not line.startswith("data: ") or line == "data: [DONE]":
            continue
        try:
            delta = json.loads(line[6:])["choices"][0]["delta"].get("content")
        except (KeyError, IndexError, ValueError):
            continue
        if delta and first is None:
            first = time.time() - t
    return first or float("nan"), time.time() - t


def med(xs: list[float]) -> str:
    return f"{statistics.median(xs):.2f}s"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--stt", default="tiny.en,base.en,small.en,distil-small.en,deepdml/faster-whisper-large-v3-turbo-ct2")
    ap.add_argument("--llm", default="hq-free,hq-smart")
    ap.add_argument("--runs", type=int, default=3)
    a = ap.parse_args()
    print(f"# Voice stack on CPU ({os.cpu_count()} cores), median of {a.runs} runs\n")

    tts(SHORT)  # warm up
    print("## Kokoro (int8)\n\n| Reply | Audio | First audio | Whole reply | Speed |\n| --- | --- | --- | --- | --- |")
    for label, text in (("short", SHORT), ("long", LONG)):
        firsts, totals, secs = [], [], 0.0
        for _ in range(a.runs):
            f, tot, pcm = tts(text)
            firsts.append(f); totals.append(tot); secs = len(pcm) / 2 / 24000
        print(f"| {label} ({len(text.split())} words) | {secs:.1f}s | {med(firsts)} | {med(totals)} | {secs / statistics.median(totals):.1f}x real time |")

    _, _, q_pcm = tts(QUESTION)
    q_wav, q_secs = wav_of(q_pcm), len(q_pcm) / 2 / 24000
    print(f"\n## Whisper (int8, greedy), a {q_secs:.1f}s question\n\n| Model | Transcribe | Speed | Heard |\n| --- | --- | --- | --- |")
    for m in [s for s in a.stt.split(",") if s]:
        try:
            stt(q_wav, m)  # loads the model
            times, text = [], ""
            for _ in range(a.runs):
                t, text = stt(q_wav, m)
                times.append(t)
            print(f"| {m} | {med(times)} | {q_secs / statistics.median(times):.1f}x | {text} |")
        except Exception as e:  # noqa: BLE001 - report and go on
            print(f"| {m} | failed: {e} | | |")

    print("\n## Text model (9Router), one short spoken answer\n\n| Model | First token | Whole answer |\n| --- | --- | --- |")
    for m in [s for s in a.llm.split(",") if s]:
        try:
            runs = [llm_first_token(m) for _ in range(a.runs)]
            print(f"| {m} | {med([r[0] for r in runs])} | {med([r[1] for r in runs])} |")
        except Exception as e:  # noqa: BLE001
            print(f"| {m} | failed: {e} | |")


if __name__ == "__main__":
    main()
