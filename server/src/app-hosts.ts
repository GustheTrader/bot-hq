import crypto from 'node:crypto';
import type { Context } from 'hono';
import { env } from './env.js';
import { db, now } from './db.js';
import { token } from './lib/ids.js';
import { userFromCookieHeader } from './lib/auth.js';
import { proxyBuildflow, proxyField, type ProxyVia } from './buildflow.js';
import { proxyHomeservice } from './homeservice.js';

/**
 * Build-flow and Home Service on origins of their own (LC-17), e.g. https://buildflow.example.com and
 * https://homeservice.example.com, instead of /buildflow/ and /homeservice/ under Bot HQ's address. Same server, same
 * proxies (buildflow.ts, homeservice.ts), same Bot HQ sign-in: only the address changes, so a page of one of those
 * apps can no longer read Bot HQ's cookies, storage or pages.
 *
 *   BUILDFLOW_ORIGIN=https://buildflow.example.com      (also serves the crew app at /field/)
 *   HOMESERVICE_ORIGIN=https://homeservice.example.com
 *
 * Point both names at this server (Caddy in the cloud image terminates TLS for all three hosts). Each app keeps its
 * paths (/buildflow/..., /field/..., /homeservice/...), so the builds need no change.
 *
 * Sign-in works like the Code tools' (code-apps.ts): Bot HQ's session cookie never reaches another host, so on Bot HQ's
 * own address a signed-in page request for /buildflow/... gets a one-minute, one-use ticket and is sent to
 * `<origin>/__bothq/enter?t=<ticket>&next=<path>`, which sets a signed cookie for that host alone. Bot HQ's web app
 * keeps framing /buildflow/... as before; the frame simply follows the redirect. Unlike the Code tools, any signed-in
 * Bot HQ user may open these apps (the same rule as under /buildflow/), and the apps are framed only by Bot HQ.
 */

export type AppHostId = 'buildflow' | 'homeservice';
export interface AppHost { id: AppHostId; name: string; origin: URL; prefixes: string[] }

const DEFS: { id: AppHostId; name: string; envName: string; prefixes: string[] }[] = [
  { id: 'buildflow', name: 'Build-flow', envName: 'BUILDFLOW_ORIGIN', prefixes: ['/buildflow', '/field'] },
  { id: 'homeservice', name: 'Home Service Team', envName: 'HOMESERVICE_ORIGIN', prefixes: ['/homeservice'] },
];
const COOKIE = 'bhq_app';
const COOKIE_TTL_S = 12 * 3600;
const TICKET_TTL_MS = 60_000;

/** The apps that have an origin of their own. An origin must be a bare http(s)://host[:port]. */
export function appHosts(): AppHost[] {
  const out: AppHost[] = [];
  for (const d of DEFS) {
    const raw = (process.env[d.envName] ?? '').trim();
    if (!raw) continue;
    let u: URL;
    try { u = new URL(raw); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || (u.pathname !== '/' && u.pathname !== '') || u.search || u.username) continue;
    out.push({ id: d.id, name: d.name, origin: new URL(u.origin), prefixes: d.prefixes });
  }
  return out;
}

/** The app a request is for, by its host (a front proxy may pass it on as X-Forwarded-Host). */
export function appHostFor(forwarded: string | null | undefined, host: string | null | undefined): AppHost | null {
  const hosts = appHosts();
  if (!hosts.length) return null;
  for (const h of [forwarded, host]) {
    const name = (h ?? '').split(',')[0].trim().toLowerCase();
    if (!name) continue;
    const hit = hosts.find((a) => a.origin.host === name || a.origin.hostname === name);
    if (hit) return hit;
  }
  return null;
}

/** The app with its own origin that serves this path on Bot HQ's address, if any. */
export function appHostForPath(pathname: string): AppHost | null {
  return appHosts().find((a) => a.prefixes.some((p) => pathname === p || pathname.startsWith(`${p}/`))) ?? null;
}

// ---------- tickets and the per-host cookie ----------

const tickets = new Map<string, { userId: string; actorId: string; app: AppHostId; exp: number }>();

export function mintAppTicket(user: { id: string; actorId?: string }, app: AppHostId): string {
  const t = now();
  for (const [k, v] of tickets) if (v.exp <= t) tickets.delete(k);
  const id = token();
  tickets.set(id, { userId: user.id, actorId: user.actorId ?? user.id, app, exp: t + TICKET_TTL_MS });
  return id;
}

function spendTicket(id: string | null, app: AppHostId) {
  const got = id ? tickets.get(id) : undefined;
  if (!got) return null;
  tickets.delete(id!);
  return got.app === app && got.exp > now() ? got : null;
}

const sign = (body: string) => crypto.createHmac('sha256', env.sessionSecret).update(`app-host:${body}`).digest('base64url');

export function appCookieValue(actorId: string, app: AppHostId, ttlS = COOKIE_TTL_S): string {
  const body = Buffer.from(JSON.stringify({ a: actorId, h: app, e: now() + ttlS * 1000 })).toString('base64url');
  return `${body}.${sign(body)}`;
}

/** The person a request's cookie names, if it is genuine, unexpired, for this app, and the account still exists. */
export function userFromAppCookie(cookieHeader: string | undefined, app: AppHostId): { name: string; email: string } | null {
  const raw = cookieHeader?.split(/;\s*/).find((p) => p.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const [body, sig] = (raw ?? '').split('.');
  if (!body || !sig) return null;
  const want = Buffer.from(sign(body));
  const got = Buffer.from(sig);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  try {
    const v = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { a?: string; h?: string; e?: number };
    if (v.h !== app || typeof v.a !== 'string' || typeof v.e !== 'number' || v.e <= now()) return null;
    const u = db.prepare('SELECT name, email FROM users WHERE id=?').get(v.a) as { name: string; email: string } | undefined;
    return u ?? null;
  } catch { return null; }
}

const safeNext = (app: AppHost, next: string | null) =>
  next && next.startsWith('/') && !next.startsWith('//') && !next.includes('\\') && app.prefixes.some((p) => next === p || next.startsWith(`${p}/`) || next.startsWith(`${p}?`))
    ? next : `${app.prefixes[0]}/`;

/** Bot HQ's own origin: the only page allowed to frame the apps, and where "sign in first" links point. */
const hqOrigin = () => { try { return new URL(env.appUrl).origin; } catch { return "'self'"; } };

// ---------- requests on an app's own host ----------

export async function handleAppHost(c: Context, app: AppHost): Promise<Response> {
  const url = new URL(c.req.url);
  if (url.pathname === '/__bothq/enter') {
    const t = spendTicket(url.searchParams.get('t'), app.id);
    const next = safeNext(app, url.searchParams.get('next'));
    if (!t) return c.redirect(next, 302); // stale or reused ticket: the app's own "sign in first" page explains
    const secure = app.origin.protocol === 'https:';
    // Framed by Bot HQ on another host: a cross-site frame needs SameSite=None (with Secure and Partitioned).
    const attrs = secure ? 'Secure; SameSite=None; Partitioned' : 'SameSite=Lax';
    return new Response(null, { status: 302, headers: {
      location: next,
      'set-cookie': `${COOKIE}=${appCookieValue(t.actorId, app.id)}; Path=/; Max-Age=${COOKIE_TTL_S}; HttpOnly; ${attrs}`,
      'cache-control': 'no-store',
    } });
  }
  if (url.pathname === '/' || url.pathname === '') return c.redirect(`${app.prefixes[0]}/`, 302);
  const via: ProxyVia = { user: userFromAppCookie(c.req.header('cookie'), app.id), home: `${env.appUrl.replace(/\/+$/, '')}/`, frameAncestors: hqOrigin() };
  const p = url.pathname;
  const under = (prefix: string) => p === prefix || p.startsWith(`${prefix}/`);
  if (app.id === 'buildflow' && under('/buildflow')) return p === '/buildflow' ? c.redirect('/buildflow/') : proxyBuildflow(c, via);
  if (app.id === 'buildflow' && under('/field')) return proxyField(c);
  if (app.id === 'homeservice' && under('/homeservice')) return p === '/homeservice' ? c.redirect(`/homeservice/${url.search}`) : proxyHomeservice(c, via);
  // Nothing else of Bot HQ is reachable on an app's host.
  return c.json({ error: 'Not found' }, 404);
}

// ---------- the old paths on Bot HQ's own address ----------

/**
 * When an app has its own origin, /buildflow/..., /field/... and /homeservice/... on Bot HQ's address only send the
 * browser there: a signed-in page request carries a ticket, anything else goes as it is (public pages, the crew app,
 * and the app's own "sign in first" answer). Writes are refused rather than redirected (a redirected POST loses its
 * body), so nothing of the app is served from Bot HQ's origin any more.
 */
export function redirectToAppHost(c: Context, app: AppHost): Response {
  const url = new URL(c.req.url);
  const method = c.req.method;
  if (method !== 'GET' && method !== 'HEAD') return c.json({ error: `${app.name} has moved to ${app.origin.origin}` }, 404);
  const target = `${url.pathname}${url.search}`;
  // The crew app signs in to Build-flow itself: it never gets a ticket.
  const user = url.pathname.startsWith('/field') ? null : userFromCookieHeader(c.req.header('cookie'));
  if (user && !url.pathname.includes('/api/')) {
    const q = new URLSearchParams({ t: mintAppTicket(user, app.id), next: target });
    return c.redirect(`${app.origin.origin}/__bothq/enter?${q}`, 302);
  }
  return c.redirect(`${app.origin.origin}${target}`, 302);
}
