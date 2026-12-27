import net from 'node:net';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Context } from 'hono';
import { appForHost } from './code-apps.js';

/**
 * Self-hosted voice (VC-01): the LiveKit server's signaling at /livekit on Bot HQ's own address, for a LiveKit that
 * listens on loopback only (a Zo has no spare public port for it). The browser then joins rooms at
 * LIVEKIT_URL=wss://<this server>/livekit; audio itself goes straight to LiveKit's UDP port, not through here.
 *
 *   LIVEKIT_PROXY_TARGET=http://127.0.0.1:7880   (unset = no proxy)
 *
 * LiveKit checks each room token itself, so these routes need no Bot HQ session.
 *
 * Where that UDP port can't be reached either (a Zo), the call's sound comes through here too, at /voice-audio: a
 * WebSocket to the voice bridge (agents/voice-worker/bridge.py), which joins the room for the browser.
 *
 *   VOICE_BRIDGE_TARGET=http://127.0.0.1:8898   (unset = the browser joins the room itself, over WebRTC)
 */
export const PREFIX = '/livekit';
export const AUDIO_PREFIX = '/voice-audio';

/** The configured target. Only a plain loopback http address: this never proxies anywhere else. */
export const livekitTarget = () => loopback(process.env.LIVEKIT_PROXY_TARGET);
export const bridgeTarget = () => loopback(process.env.VOICE_BRIDGE_TARGET);

function loopback(value: string | undefined): URL | null {
  const raw = (value ?? '').trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) || (u.pathname !== '/' && u.pathname !== '') || u.search) return null;
    return u;
  } catch {
    return null;
  }
}

/** /livekit/rtc/validate → /rtc/validate. Null for anything outside the prefix. */
export function stripPrefix(pathAndQuery: string, prefix = PREFIX): string | null {
  if (pathAndQuery === prefix) return '/';
  if (!pathAndQuery.startsWith(`${prefix}/`) && !pathAndQuery.startsWith(`${prefix}?`)) return null;
  const rest = pathAndQuery.slice(prefix.length);
  return rest.startsWith('?') ? `/${rest}` : rest;
}

const HOP = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'cookie', 'x-forwarded-host', 'x-forwarded-for', 'x-forwarded-proto']);

/** Plain HTTP requests (the client's /rtc/validate check when a join fails, and LiveKit's twirp API). */
export async function proxyLivekit(c: Context) {
  const target = livekitTarget();
  const url = new URL(c.req.url);
  const path = stripPrefix(url.pathname + url.search);
  if (!target || path === null) return c.json({ error: 'not found' }, 404);
  const headers = new Headers();
  c.req.raw.headers.forEach((v, k) => { if (!HOP.has(k.toLowerCase())) headers.set(k, v); });
  const method = c.req.method;
  try {
    const r = await fetch(new URL(path, target), { method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : await c.req.arrayBuffer(), redirect: 'manual' });
    const out = new Headers(r.headers);
    out.delete('content-encoding');
    out.delete('content-length');
    return new Response(r.body, { status: r.status, headers: out });
  } catch {
    return c.json({ error: 'voice server unavailable' }, 502);
  }
}

/** The signaling WebSocket (/livekit/rtc/v1?access_token=…) and the bridge's (/voice-audio), piped as they are. */
export function attachLivekitRelay(server: Server) {
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Nothing in here may throw: an exception in an 'upgrade' listener takes the whole server down.
    try { relay(req, socket, head); } catch { socket.destroy(); }
  });
}

function relay(req: IncomingMessage, socket: Duplex, head: Buffer) {
  if (appForHost(req.headers['x-forwarded-host'] as string | undefined, req.headers.host)) return; // a Code tool's socket
  const audio = stripPrefix(req.url ?? '', AUDIO_PREFIX);
  const path = audio ?? stripPrefix(req.url ?? '');
  if (path === null) return; // not ours
  const target = audio === null ? livekitTarget() : bridgeTarget();
  if (!target) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const up = net.connect(Number(target.port || 80), target.hostname.replace(/^\[|\]$/g, ''));
  const lines = [`${req.method} ${path} HTTP/1.1`];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const k = req.rawHeaders[i];
    const key = k.toLowerCase();
    if (key === 'host' || key === 'cookie' || key.startsWith('x-forwarded-')) continue;
    lines.push(`${k}: ${req.rawHeaders[i + 1]}`);
  }
  lines.push(`Host: ${target.host}`);
  up.on('connect', () => {
    up.write(lines.join('\r\n') + '\r\n\r\n');
    if (head?.length) up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  const end = () => { up.destroy(); socket.destroy(); };
  up.on('error', end);
  socket.on('error', end);
  up.on('close', () => socket.destroy());
  socket.on('close', () => up.destroy());
}
