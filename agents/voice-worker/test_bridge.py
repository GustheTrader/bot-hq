"""Who gets a place on the voice bridge. Needs only Python: `python test_bridge.py` (LiveKit and websockets are stand-ins)."""
import asyncio
import base64
import hashlib
import hmac
import json
import os
import sys
import time
import types
import unittest
from unittest import mock


class Closed(Exception):
    pass


for name in ("livekit", "livekit.rtc", "websockets", "websockets.asyncio", "websockets.asyncio.server", "websockets.exceptions"):
    sys.modules[name] = mock.MagicMock()
sys.modules["livekit"].rtc = sys.modules["livekit.rtc"]
sys.modules["websockets.exceptions"].ConnectionClosed = Closed
os.environ["LIVEKIT_API_SECRET"] = "a-test-secret"
import bridge  # noqa: E402


def token(secret="a-test-secret", exp=60, video=None):
    part = lambda o: base64.urlsafe_b64encode(json.dumps(o).encode()).rstrip(b"=").decode()
    body = part({"alg": "HS256"}) + "." + part({"exp": time.time() + exp, "video": video or {"roomJoin": True}})
    sig = hmac.new(secret.encode(), body.encode(), hashlib.sha256).digest()
    return body + "." + base64.urlsafe_b64encode(sig).rstrip(b"=").decode()


class Socket:
    def __init__(self, first=None):
        self.first, self.closed = first, None

    async def recv(self):
        if self.first is None:
            await asyncio.sleep(3600)
        return self.first

    async def close(self, code=1000, reason=""):
        self.closed = code


class Places(unittest.IsolatedAsyncioTestCase):
    def test_token(self):
        self.assertTrue(bridge.valid(token()))
        for bad in (token(secret="other"), token(exp=-1), token(video={"roomJoin": False}), "a.b.c", "", token()[:-4] + "AAAA"):
            self.assertFalse(bridge.valid(bad), bad[:20])
        with mock.patch.object(bridge, "SECRET", ""):
            self.assertFalse(bridge.valid(token(secret="")))

    async def test_strangers_take_no_place(self):
        joined, full, hold = [], asyncio.Event(), asyncio.Event()

        async def run(self, t):
            joined.append(t)
            if len(joined) == bridge.MAX_CALLS:
                full.set()
            await hold.wait()

        with mock.patch.object(bridge.Bridge, "run", run), mock.patch.object(bridge.Bridge, "close", mock.AsyncMock()):
            silent = [asyncio.create_task(bridge.handle(Socket())) for _ in range(bridge.MAX_CALLS * 3)]
            for first in ("not json", "[]", '{"type":"join"}', '{"type":"join","token":5}', json.dumps({"type": "join", "token": token(secret="x")})):
                ws = Socket(first)
                await bridge.handle(ws)
                self.assertEqual(ws.closed, 1008, first[:30])
            good = json.dumps({"type": "join", "token": token()})
            calls = [asyncio.create_task(bridge.handle(Socket(good))) for _ in range(bridge.MAX_CALLS)]
            await asyncio.wait_for(full.wait(), 10)
            late = Socket(good)
            await bridge.handle(late)
            self.assertEqual(late.closed, 1013)
            hold.set()
            await asyncio.gather(*calls)
            self.assertEqual(bridge.calls, 0)
            for t in silent:
                t.cancel()


if __name__ == "__main__":
    unittest.main()
