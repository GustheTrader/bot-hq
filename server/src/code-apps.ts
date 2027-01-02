import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { Hono, type Context } from 'hono';
import { env } from './env.js';
import { db, now } from './db.js';
import { exec, execFile } from 'node:child_process';
import { requireUser, type AuthVars } from './lib/auth.js';
import { token } from './lib/ids.js';
import { findT3Bin } from './code-workspace.js';

/**
 * The Code tab's tools: T3 Code, OpenCode, herdr (in a web terminal), Cloudroom (its Linux desktop
 * interface) and Pi Roam (the Pi agent's own workspace, built on Pi Durable),
 * each running on this computer on a loopback port and shown inside Bot HQ. They expect the root of their own web
 * address, so each one gets a subdomain of CODE_DOMAIN (t3.<domain>, opencode.<domain>, herdr.<domain>,
 * cloudroom.<domain>) pointed at this server, and this file routes those hosts to the tool, page requests and
 * WebSockets alike.
 *
 * RaceWise (racewise.<domain>, horse racing) and QS.terminal (qs.<domain>, prediction markets) are served the same way
 * and shown under Racing & Markets in the sidebar. QS.terminal can place orders: it asks for its own key (QS_API_TOKEN)
 * on every order or change, and Bot HQ never adds that key, so opening it here only lets a person look.
 *
 * These tools run commands on the computer, so only its owner may open them, plus the accounts named in
 * CODE_ALLOWED_EMAILS. Bot HQ's session cookie does not reach another host, so the Code tab asks for a one-time
 * ticket (one minute, one tool) and opens `https://<tool>.<domain>/__bothq/enter?t=<ticket>`; that sets a signed
 * cookie for that host alone (Partitioned, so it also works inside Bot HQ's frame) and every later request checks it.
 *
 *   CODE_DOMAIN=example.com
 *   CODE_APPS=t3=http://127.0.0.1:3090,opencode=http://127.0.0.1:4096,herdr=http://127.0.0.1:7681,cloudroom=http://127.0.0.1:9850,racewise=http://127.0.0.1:3430,qs=http://127.0.0.1:8010   (the defaults;
 *             with CODE_LOCAL also roam=http://127.0.0.1:8799)
 *   CODE_ALLOWED_EMAILS=a@example.com,b@example.com   (besides the owner; empty = the owner only)
 *   CODE_HOST_PREFIX=vv-   (optional: hosts become vv-t3.<domain>, vv-opencode.<domain>, …)
 *   CODE_LOCAL=1   (a laptop with no domain: the tools open at their own loopback address, each in its own tab. Only while Bot HQ
 *                   listens on loopback alone, HOST=127.0.0.1, so nobody but this machine is handed such an address)
 */

export type CodeAppId = 't3' | 'opencode' | 'herdr' | 'cloudroom' | 'roam' | 'racewise' | 'qs';
export interface CodeApp { id: CodeAppId; name: string; target: URL }

const NAMES: Record<CodeAppId, string> = { t3: 'T3 Code', opencode: 'OpenCode', herdr: 'herdr', cloudroom: 'Cloudroom', roam: 'Pi Roam', racewise: 'RaceWise', qs: 'QS.terminal' };
const DEFAULTS = 't3=http://127.0.0.1:3090,opencode=http://127.0.0.1:4096,herdr=http://127.0.0.1:7681,cloudroom=http://127.0.0.1:9850,racewise=http://127.0.0.1:3430,qs=http://127.0.0.1:8010';
const LOCAL_DEFAULTS = `${DEFAULTS},roam=http://127.0.0.1:8799`;
const COOKIE = 'bhq_code';
const COOKIE_TTL_S = 12 * 3600;
const TICKET_TTL_MS = 60_000;

export const codeDomain = () => (process.env.CODE_DOMAIN ?? '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');

/** A laptop with no domain (see CODE_LOCAL above). Refused unless Bot HQ itself is reachable from this machine alone. */
export const codeLocal = () => !codeDomain() && process.env.CODE_LOCAL === '1' && ['127.0.0.1', 'localhost', '::1'].includes((process.env.HOST ?? '').trim());

/** The configured tools. A target must be a plain loopback http address: this never proxies anywhere else. */
export function codeApps(): CodeApp[] {
  if (!codeDomain() && !codeLocal()) return [];
  const out: CodeApp[] = [];
  for (const part of (process.env.CODE_APPS || (codeLocal() ? LOCAL_DEFAULTS : DEFAULTS)).split(',')) {
    const [id, raw] = part.split('=').map((s) => s?.trim());
    if (!id || !raw || !Object.hasOwn(NAMES, id)) continue;
    // Pi Roam's page only runs at the address Roam itself serves, so it cannot go through the subdomain proxy below.
    if (id === 'roam' && !codeLocal()) continue;
    let target: URL;
    try { target = new URL(raw); } catch { continue; }
    if (target.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) || target.pathname !== '/' || target.search) continue;
    out.push({ id: id as CodeAppId, name: NAMES[id as CodeAppId], target });
  }
  return out;
}

/**
 * CODE_HOST_PREFIX: put before each tool's name in its host, for a domain several computers share
 * (CODE_HOST_PREFIX=vv- gives vv-opencode.<domain>, vv-t3.<domain>). Letters, digits and dashes only. A value set
 * but not valid is null: then no host matches at all (fail closed), since reading it as "no prefix" would accept the
 * bare tool names this setting exists to leave to the other computers.
 */
export const codeHostPrefix = (): string | null => {
  const p = (process.env.CODE_HOST_PREFIX ?? '').trim().toLowerCase();
  if (p === '' || /^[a-z0-9][a-z0-9-]{0,30}$/.test(p)) return p;
  if (!warnedPrefix) {
    warnedPrefix = true;
    console.warn(`[code] CODE_HOST_PREFIX=${JSON.stringify(process.env.CODE_HOST_PREFIX)} is not valid (letters, digits and dashes): the Code tab's tools answer on no host until it is fixed`);
  }
  return null;
};
let warnedPrefix = false;

/** On a laptop, the tool's own address: nothing rewrites its headers there, so the Code tab opens it in its own tab. */
export const appUrl = (app: CodeApp) => codeLocal() ? app.target.href : `https://${codeHostPrefix() ?? ''}${app.id}.${codeDomain()}/`;

/** The tool a request is for, by its host (Zo's front proxy may pass it on as X-Forwarded-Host). */
export function appForHost(forwarded: string | null | undefined, host: string | null | undefined): CodeApp | null {
  const domain = codeDomain();
  if (!domain) return null;
  const prefix = codeHostPrefix();
  if (prefix === null) return null; // an invalid prefix matches nothing
  for (const h of [forwarded, host]) {
    const name = (h ?? '').split(',')[0].trim().toLowerCase().replace(/:\d+$/, '');
    if (!name.endsWith(`.${domain}`)) continue;
    const label = name.slice(0, -domain.length - 1);
    if (!label.startsWith(prefix)) continue;
    const sub = label.slice(prefix.length);
    const app = codeApps().find((a) => a.id === sub);
    if (app) return app;
  }
  return null;
}

/** Only the owner of the bots' computer (not a workspace member) may open tools that run commands on it. */
export const ownsComputer = (userId: string) => !!db.prepare("SELECT 1 FROM bots WHERE user_id=? AND engine='primary'").get(userId);

/** CODE_ALLOWED_EMAILS, lower-cased. Read on every check, so a changed .env takes effect at the next restart. */
const allowedEmails = () => new Set((process.env.CODE_ALLOWED_EMAILS ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean));

/**
 * May this person open the Code tools? The computer's owner, or an account named in CODE_ALLOWED_EMAILS.
 * Always asked of the person signed in (a team member's own id, never the workspace owner's they act in).
 */
export function mayOpenCode(personId: string): boolean {
  if (ownsComputer(personId)) return true;
  const list = allowedEmails();
  if (!list.size) return false;
  const row = db.prepare('SELECT email FROM users WHERE id=?').get(personId) as { email?: string } | undefined;
  return !!row?.email && list.has(row.email.trim().toLowerCase());
}

// ---------- tickets and the per-host cookie ----------

const tickets = new Map<string, { userId: string; app: CodeAppId; exp: number }>();

export function mintTicket(userId: string, app: CodeAppId): string {
  const t = now();
  for (const [k, v] of tickets) if (v.exp <= t) tickets.delete(k);
  const id = token();
  tickets.set(id, { userId, app, exp: t + TICKET_TTL_MS });
  return id;
}

/** Spends a ticket: valid once, for one tool, within a minute. */
export function spendTicket(id: string | null | undefined, app: CodeAppId): string | null {
  const got = id ? tickets.get(id) : undefined;
  if (!got) return null;
  tickets.delete(id!);
  return got.app === app && got.exp > now() ? got.userId : null;
}

const sign = (body: string) => crypto.createHmac('sha256', env.sessionSecret).update(`code-app:${body}`).digest('base64url');

export function cookieValue(userId: string, app: CodeAppId): string {
  const body = Buffer.from(JSON.stringify({ u: userId, a: app, e: now() + COOKIE_TTL_S * 1000 })).toString('base64url');
  return `${body}.${sign(body)}`;
}

/** The person a request's cookie names, if it is genuine, unexpired, for this tool, and they may still open Code. */
export function userFromCodeCookie(cookieHeader: string | undefined, app: CodeAppId): string | null {
  const raw = cookieHeader?.split(/;\s*/).find((p) => p.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const [body, sig] = (raw ?? '').split('.');
  if (!body || !sig) return null;
  const want = Buffer.from(sign(body));
  const got = Buffer.from(sig);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  try {
    const v = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { u?: string; a?: string; e?: number };
    if (v.a !== app || typeof v.u !== 'string' || typeof v.e !== 'number' || v.e <= now()) return null;
    return mayOpenCode(v.u) ? v.u : null;
  } catch { return null; }
}

/** The request's Cookie header without ours, so the tool never sees Bot HQ's pass. */
const withoutOurCookie = (header: string | undefined) => (header ?? '').split(/;\s*/).filter((p) => p && !p.startsWith(`${COOKIE}=`)).join('; ');

// ---------- page requests ----------

const OPEN_FROM_HQ = (name: string) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${name}</title><body style="font:15px system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0"><p>Open ${name} from Bot HQ's Code tab. It signs you in here.</p></body>`;
const DROP_REQ = new Set(['host', 'cookie', 'connection', 'content-length', 'accept-encoding', 'x-forwarded-host', 'x-forwarded-for', 'x-forwarded-proto']);
const DROP_RES = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'x-frame-options']);

/** Lets Bot HQ frame the tool: no X-Frame-Options, no frame-ancestors. Everything else in its policy stays. */
export function frameable(csp: string): string {
  return csp.split(';').map((d) => d.trim()).filter((d) => d && !/^frame-ancestors\b/i.test(d)).join('; ');
}

/**
 * Inside Bot HQ's frame the tool is on another site, where browsers keep only cookies marked for that use, so
 * the tool's own cookies (T3's session, for one) are passed on as Secure, SameSite=None and Partitioned.
 */
export function partitionCookie(setCookie: string): string {
  const parts = setCookie.split(';').map((s) => s.trim()).filter((p) => p && !/^(samesite|partitioned|secure)\b/i.test(p));
  return [...parts, 'Secure', 'SameSite=None', 'Partitioned'].join('; ');
}

/**
 * T3 pairs each browser once with a one-time token. When this browser has no T3 session yet, Bot HQ (which runs
 * on the same computer) issues a two-minute token with T3's own CLI and sends the frame to T3's pairing link, so
 * the person never types one. The token rides in the link's #fragment and is never logged.
 */
let pairT3 = (): Promise<string | null> => new Promise((resolve) => {
  const bin = findT3Bin();
  if (!bin) return resolve(null);
  execFile(bin, ['auth', 'pairing', 'create', '--ttl', '2m', '--label', 'Bot HQ', '--json'], { timeout: 20_000 }, (err, stdout) => {
    if (err) return resolve(null);
    try { const cred = JSON.parse(String(stdout)).credential; resolve(typeof cred === 'string' && cred ? `/pair#token=${encodeURIComponent(cred)}` : null); } catch { resolve(null); }
  });
});
export function setT3PairerForTests(fn: () => Promise<string | null>) { pairT3 = fn; }

/**
 * Pi Roam signs a browser in with an owner link, which its own command prints (`pi-roam login --link`). Like T3's, it
 * rides in the frame's address and is never logged. The command gets a bare environment: it would start Roam if it
 * were stopped, and Bot HQ's keys must not end up in an agent's process.
 */
const ROAM_ENV = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'ComSpec', 'HOME', 'USER', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR'];
function roamCommand(): string {
  const installed = process.platform === 'win32' && process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Pi', 'install', 'bin', 'pi-roam.cmd') : '';
  return installed && fs.existsSync(installed) ? installed : 'pi-roam';
}
/** The path of the owner link in what `pi-roam login --link` printed: this machine's address only, never another host's. */
export function roamLinkPath(out: string, app: CodeApp): string | null {
  for (const m of out.matchAll(/https?:\/\/[^\s"'<>]+/g)) {
    let u: URL;
    try { u = new URL(m[0]); } catch { continue; }
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) || u.port !== app.target.port) continue;
    if (u.pathname.startsWith('//') || (u.pathname === '/' && !u.search && !u.hash)) continue;
    return u.pathname + u.search + u.hash;
  }
  return null;
}
let pairRoam = (app: CodeApp): Promise<string | null> => new Promise((resolve) => {
  const childEnv = Object.fromEntries(ROAM_ENV.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]]])));
  exec(`"${roamCommand()}" login --link`, { timeout: 20_000, env: childEnv, windowsHide: true }, (err, stdout) => resolve(err ? null : roamLinkPath(String(stdout), app)));
});
export function setRoamPairerForTests(fn: (app: CodeApp) => Promise<string | null>) { pairRoam = fn; }

/** Where to send a browser so the tool knows it: the tool's own one-time sign-in link, or null when it needs none. */
async function signInPath(app: CodeApp, cookies: string): Promise<string | null> {
  if (app.id === 't3') return (await t3SignedIn(app, cookies)) ? null : pairT3();
  if (app.id === 'roam') return (await running(app)) ? pairRoam(app) : null;
  return null;
}

/** The tool's address for this request: only the path and query change, so a `//host` path cannot leave loopback. */
export function upstreamUrl(app: CodeApp, pathname: string, search: string): URL {
  const u = new URL(app.target.href);
  u.pathname = pathname;
  u.search = search;
  return u;
}

/** Does T3 accept this browser's session? Asked of T3 itself, so a stale or revoked cookie still leads to pairing. */
async function t3SignedIn(app: CodeApp, cookies: string): Promise<boolean> {
  if (!cookies) return false;
  try {
    const r = await fetch(upstreamUrl(app, '/api/auth/session', ''), { headers: { cookie: cookies }, signal: AbortSignal.timeout(3000) });
    return r.ok && (await r.json() as { authenticated?: unknown })?.authenticated === true;
  } catch { return false; }
}

export async function handleCodeApp(c: Context, app: CodeApp): Promise<Response> {
  const url = new URL(c.req.url);
  if (url.pathname === '/__bothq/enter') {
    const userId = spendTicket(url.searchParams.get('t'), app.id);
    if (!userId || !mayOpenCode(userId)) return c.html(OPEN_FROM_HQ(app.name), 401);
    const next = url.searchParams.get('next') ?? '/';
    const asked = next.startsWith('/') && !next.startsWith('//') && !next.includes('\\') ? next : '/';
    const safe = (await signInPath(app, withoutOurCookie(c.req.header('cookie')))) ?? asked;
    return new Response(null, { status: 302, headers: {
      location: safe,
      'set-cookie': `${COOKIE}=${cookieValue(userId, app.id)}; Path=/; Max-Age=${COOKIE_TTL_S}; HttpOnly; Secure; SameSite=None; Partitioned`,
      'cache-control': 'no-store',
    } });
  }
  if (!userFromCodeCookie(c.req.header('cookie'), app.id)) {
    return url.pathname.startsWith('/api') ? c.json({ error: 'unauthenticated' }, 401) : c.html(OPEN_FROM_HQ(app.name), 401);
  }
  const headers = new Headers();
  c.req.raw.headers.forEach((v, k) => { if (!DROP_REQ.has(k.toLowerCase())) headers.set(k, v); });
  const cookies = withoutOurCookie(c.req.header('cookie'));
  if (cookies) headers.set('cookie', cookies);
  if (headers.has('origin')) headers.set('origin', app.target.origin);
  const method = c.req.method;
  let r: Response;
  try {
    r = await fetch(upstreamUrl(app, url.pathname, url.search), {
      method, headers, redirect: 'manual',
      body: method === 'GET' || method === 'HEAD' ? undefined : await c.req.arrayBuffer(),
    });
  } catch {
    return c.html(`<!doctype html><meta charset="utf-8"><p style="font:15px system-ui,sans-serif;padding:2rem">${app.name} is not answering on this computer.</p>`, 502);
  }
  const out = new Headers();
  r.headers.forEach((v, k) => {
    const key = k.toLowerCase();
    if (DROP_RES.has(key) || key === 'set-cookie') return;
    if (key === 'content-security-policy') { const p = frameable(v); if (p) out.set(k, p); return; }
    out.set(k, v);
  });
  for (const sc of r.headers.getSetCookie?.() ?? []) out.append('set-cookie', partitionCookie(sc));
  const loc = out.get('location');
  if (loc?.startsWith(app.target.origin)) out.set('location', loc.slice(app.target.origin.length) || '/');
  return new Response(r.body, { status: r.status, headers: out });
}

// ---------- WebSockets (T3's and OpenCode's live updates, herdr's terminal) ----------

/** Pipes a tool's WebSocket upgrade straight through after the cookie check. Other upgrades are left alone. */
export function attachCodeSockets(server: Server) {
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const app = appForHost(req.headers['x-forwarded-host'] as string | undefined, req.headers.host);
    if (!app) return; // not ours
    if (!userFromCodeCookie(req.headers.cookie, app.id)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const up = net.connect(Number(app.target.port || 80), app.target.hostname.replace(/^\[|\]$/g, ''));
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i];
      const key = k.toLowerCase();
      if (key === 'host' || key === 'x-forwarded-host' || key === 'x-forwarded-for' || key === 'x-forwarded-proto') continue;
      let v = req.rawHeaders[i + 1];
      if (key === 'cookie') { v = withoutOurCookie(v); if (!v) continue; }
      if (key === 'origin') v = app.target.origin;
      lines.push(`${k}: ${v}`);
    }
    lines.push(`Host: ${app.target.host}`);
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
  });
}

// ---------- the Code tab's API ----------

export const codeApi = new Hono<AuthVars>();
codeApi.use('*', requireUser);

/** The person signed in: a team member acting in the owner's workspace is themself here, not the owner. */
const person = (u: { id: string; actorId?: string }) => u.actorId ?? u.id;

/** Is the tool answering on its loopback port? A short check, so the tab can say "not running" instead of a blank frame. */
async function running(app: CodeApp): Promise<boolean> {
  try { const r = await fetch(app.target, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(1500) }); await r.body?.cancel(); return true; } catch { return false; }
}

codeApi.get('/apps', async (c) => {
  const user = c.get('user');
  const apps = codeApps();
  // `owner` keeps its name for the web app: it means "may open the Code tools".
  const owner = mayOpenCode(person(user));
  const list = owner ? await Promise.all(apps.map(async (a) => ({ id: a.id, name: a.name, url: appUrl(a), running: await running(a) }))) : [];
  return c.json({ domain: codeDomain() || null, local: codeLocal(), owner, apps: list });
});

codeApi.post('/apps/:id/enter', async (c) => {
  const user = c.get('user');
  const who = person(user);
  if (!mayOpenCode(who)) return c.json({ error: 'Only the owner of the bots’ computer, and the accounts the owner allows, can open the Code tools: they run commands on it.' }, 403);
  const app = codeApps().find((a) => a.id === c.req.param('id'));
  if (!app) return c.json({ error: 'That Code tool is not set up on this server.' }, 404);
  if (codeLocal()) return c.json({ url: new URL((await signInPath(app, '')) ?? '/', appUrl(app)).href });
  const next = c.req.query('next');
  const q = new URLSearchParams({ t: mintTicket(who, app.id) });
  if (next && next.startsWith('/') && !next.startsWith('//')) q.set('next', next);
  return c.json({ url: `${appUrl(app)}__bothq/enter?${q}` });
});
