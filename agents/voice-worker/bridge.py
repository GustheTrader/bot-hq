"""Bot HQ voice bridge: a self-hosted call over one WebSocket, for a server the browser cannot reach over UDP.

A WebRTC call needs UDP (or a public TCP port) into the LiveKit server. A Zo has neither: its tunnels carry TCP only and
its NAT drops the browser's packets. So the browser sends its microphone to Bot HQ over the address it already uses
(/voice-audio, server/src/livekit-proxy.ts), and this process joins the LiveKit room next door on its behalf. The voice
worker sees an ordinary caller.

What passes over the socket (web/src/voice/bridge.ts is the other end):
  browser → here   {"type":"join","token":<room token>} first; then binary PCM16 mono 24 kHz (the mic), {"type":"note","text"}
  here → browser   binary PCM16 mono 24 kHz (the bot); {"type":"agent"} the worker joined; "state", "caption", "task"; "closed"

The room token is the caller's pass. It is checked here first, so only a call Bot HQ started takes one of the places.
Settings: LIVEKIT_API_SECRET (as Bot HQ's), LIVEKIT_URL (ws://127.0.0.1:7880), VOICE_BRIDGE_PORT (8898, loopback only), VOICE_BRIDGE_MAX (8 calls).
"""
from __future__ import annotations

import array
import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import time

from livekit import rtc
from websockets.asyncio.server import ServerConnection, serve
from websockets.exceptions import ConnectionClosed

log = logging.getLogger("bothq-bridge")

LIVEKIT_URL = os.environ.get("LIVEKIT_URL", "ws://127.0.0.1:7880")
SECRET = os.environ.get("LIVEKIT_API_SECRET", "")
PORT = int(os.environ.get("VOICE_BRIDGE_PORT", "8898"))
MAX_CALLS = int(os.environ.get("VOICE_BRIDGE_MAX", "8"))
RATE = 24000
FRAME_MS = 40
# The room's audio track never stops, so silence is dropped after this long. Shorter pauses are part of the speech.
SILENCE_TAIL_FRAMES = 500 // FRAME_MS
# The mic plays into the room in real time: after a network stall the backlog is dropped instead of delaying the call.
MAX_MIC_BACKLOG_S = 0.6

calls = 0


def is_agent(p: rtc.RemoteParticipant) -> bool:
    return p.kind == rtc.ParticipantKind.PARTICIPANT_KIND_AGENT or p.identity.startswith("agent-")


def quiet(pcm: bytes) -> bool:
    samples = array.array("h", pcm)
    return not samples or max(max(samples), -min(samples)) < 40


def valid(token: str) -> bool:
    """A room token Bot HQ signed (server/src/voice-local.ts, livekitToken) that has not run out."""
    try:
        head, body, sig = token.split(".")
        part = lambda s: base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))
        good = hmac.new(SECRET.encode(), f"{head}.{body}".encode(), hashlib.sha256).digest()
        claims = json.loads(part(body))
        return bool(SECRET) and hmac.compare_digest(good, part(sig)) and claims["exp"] > time.time() and claims["video"]["roomJoin"] is True
    except (ValueError, KeyError, TypeError):
        return False


class Bridge:
    def __init__(self, ws: ServerConnection):
        self.ws = ws
        self.room = rtc.Room()
        self.mic = rtc.AudioSource(RATE, 1)
        self.agent: str | None = None
        self.tasks: set[asyncio.Task] = set()

    def go(self, coro) -> None:
        t = asyncio.create_task(coro)
        self.tasks.add(t)
        t.add_done_callback(self.done)

    def done(self, t: asyncio.Task) -> None:
        self.tasks.discard(t)
        if not t.cancelled() and t.exception() and not isinstance(t.exception(), ConnectionClosed):
            log.warning("call task failed: %r", t.exception())

    async def say(self, kind: str, **more) -> None:
        await self.ws.send(json.dumps({"type": kind, **more}))

    async def join(self, token: str) -> None:
        room = self.room
        room.on("participant_connected", self.see)
        room.on("participant_disconnected", lambda p: p.identity == self.agent and self.go(self.leave(self.why(p))))
        room.on("participant_attributes_changed", lambda changed, p: p.identity == self.agent and self.state(changed))
        room.on("track_subscribed", lambda track, _pub, _p: track.kind == rtc.TrackKind.KIND_AUDIO and self.go(self.play(track)))
        room.on("disconnected", lambda *_: self.go(self.leave("Call dropped")))
        room.register_text_stream_handler("lk.transcription", lambda r, who: self.go(self.caption(r, who)))
        room.register_text_stream_handler("bothq.task", lambda r, _who: self.go(self.task(r)))
        await room.connect(LIVEKIT_URL, token)
        track = rtc.LocalAudioTrack.create_audio_track("mic", self.mic)
        await room.local_participant.publish_track(track, rtc.TrackPublishOptions(source=rtc.TrackSource.SOURCE_MICROPHONE))
        for p in list(room.remote_participants.values()):
            self.see(p)

    def see(self, p: rtc.RemoteParticipant) -> None:
        if self.agent or not is_agent(p):
            return
        self.agent = p.identity
        self.go(self.say("agent"))
        self.state(p.attributes)

    def state(self, attributes: dict[str, str]) -> None:
        if attributes.get("lk.agent.state"):
            self.go(self.say("state", state=attributes["lk.agent.state"]))

    @staticmethod
    def why(p: rtc.RemoteParticipant) -> str:
        """Nothing when the worker hung up itself (end_the_call), so the browser ends the call without an error."""
        return "" if p.disconnect_reason == rtc.DisconnectReason.CLIENT_INITIATED else "The voice agent left the call"

    async def leave(self, reason: str) -> None:
        await self.say("closed", reason=reason)
        await self.ws.close()

    async def play(self, track: rtc.Track) -> None:
        """The bot's voice, in real time, without the silence between its turns."""
        stream = rtc.AudioStream(track, sample_rate=RATE, num_channels=1, frame_size_ms=FRAME_MS)
        silent = SILENCE_TAIL_FRAMES
        try:
            async for ev in stream:
                pcm = bytes(ev.frame.data)
                silent = silent + 1 if quiet(pcm) else 0
                if silent <= SILENCE_TAIL_FRAMES:
                    await self.ws.send(pcm)
        finally:
            await stream.aclose()

    async def caption(self, reader: rtc.TextStreamReader, who: str) -> None:
        a = reader.info.attributes or {}
        seg = a.get("lk.segment_id") or reader.info.stream_id
        if who == self.room.local_participant.identity:  # the caller's words: each stream holds the whole segment so far
            await self.say("caption", id=seg, role="user", text=await reader.read_all(), final=a.get("lk.transcription_final") == "true", mode="set")
            return
        async for chunk in reader:
            await self.say("caption", id=seg, role="assistant", text=chunk, final=False, mode="append")
        await self.say("caption", id=seg, role="assistant", text="", final=True, mode="append")

    async def task(self, reader: rtc.TextStreamReader) -> None:
        try:
            t = json.loads(await reader.read_all())
            await self.say("task", seq=int(t["seq"]), request=str(t.get("request") or ""))
        except (ValueError, KeyError, TypeError):
            pass  # not ours

    async def hear(self, pcm: bytes) -> None:
        pcm = pcm[: len(pcm) & ~1]
        if pcm and self.mic.queued_duration < MAX_MIC_BACKLOG_S:
            await self.mic.capture_frame(rtc.AudioFrame(pcm, RATE, 1, len(pcm) // 2))

    async def run(self, token: str) -> None:
        await self.join(token)
        async for m in self.ws:
            if isinstance(m, bytes):
                await self.hear(m)
                continue
            ev = json.loads(m)
            if ev.get("type") == "note" and ev.get("text"):
                await self.room.local_participant.send_text(str(ev["text"])[:8000], topic="bothq.note")

    async def close(self) -> None:
        for t in list(self.tasks):
            t.cancel()
        await self.room.disconnect()
        await self.mic.aclose()


async def handle(ws: ServerConnection) -> None:
    global calls
    try:
        first = json.loads(await asyncio.wait_for(ws.recv(), 10))
        token = first["token"] if first["type"] == "join" else ""
    except (ConnectionClosed, asyncio.TimeoutError, ValueError, KeyError, TypeError):
        token = ""
    if not isinstance(token, str) or not valid(token):
        await ws.close(1008, "not a call")
        return
    if calls >= MAX_CALLS:
        await ws.close(1013, "too many calls")
        return
    calls += 1
    bridge = Bridge(ws)
    try:
        await bridge.run(token)
    except (ConnectionClosed, asyncio.TimeoutError, ValueError, AttributeError):
        pass  # the browser left, or never spoke our language
    except Exception as e:  # noqa: BLE001 - a room that can't be joined ends this call, not the others
        log.warning("call failed: %s", type(e).__name__)
        try:
            await bridge.say("closed", reason="Couldn’t join the call")
        except ConnectionClosed:
            pass
    finally:
        calls -= 1
        await bridge.close()


async def main() -> None:
    if not SECRET:
        raise SystemExit("LIVEKIT_API_SECRET is not set")
    # Pings keep the socket open through proxies that close quiet ones.
    async with serve(handle, "127.0.0.1", PORT, max_size=64 * 1024, ping_interval=20, ping_timeout=20, compression=None):
        log.info("voice bridge on 127.0.0.1:%s → %s", PORT, LIVEKIT_URL)
        await asyncio.Future()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    asyncio.run(main())
