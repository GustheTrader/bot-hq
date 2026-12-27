import type { Context, MiddlewareHandler } from 'hono';
import crypto from 'node:crypto';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { env } from '../env.js';
import { db, now } from '../db.js';
import { token } from './ids.js';
import { checkAccessToken, tokenFromHeader } from '../access-tokens.js';
import type { User } from '../types.js';

const COOKIE = 'grokbot_session';
const TTL_MS = 30 * 24 * 3600 * 1000;

export type AuthVars = { Variables: { user: User } };

export function createSession(c: Context, userId: string) {
  const t = token();
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(t, userId, now(), now() + TTL_MS);
  setCookie(c, COOKIE, t, { httpOnly: true, sameSite: 'Lax', secure: env.appUrl.startsWith('https:'), path: '/', maxAge: TTL_MS / 1000 });
}

export function destroySession(c: Context) {
  const t = getCookie(c, COOKIE);
  if (t) db.prepare('DELETE FROM auth_sessions WHERE token=?').run(t);
  deleteCookie(c, COOKIE, { path: '/' });
}

export function userFromToken(t: string | undefined): User | null {
  if (!t) return null;
  // A workspace member works in the owner's workspace: their session carries the owner's id (see team-members.ts).
  const r = db
    .prepare(`SELECT u.*, m.workspace_id, o.name AS owner_name FROM auth_sessions s JOIN users u ON u.id=s.user_id
      LEFT JOIN workspace_members m ON m.user_id=u.id LEFT JOIN users o ON o.id=m.workspace_id
      WHERE s.token=? AND s.expires_at>?`)
    .get(t, now()) as any;
  if (!r) return null;
  return { id: r.workspace_id ?? r.id, email: r.email, name: r.name, avatarUrl: r.avatar_url, actorId: r.id, workspaceOwner: r.workspace_id ? r.owner_name : null };
}

/** The session token a Cookie header carries, or null (missing or malformed). */
export function sessionTokenFromCookieHeader(cookieHeader: string | undefined): string | null {
  const m = cookieHeader?.split(/;\s*/).find((p) => p.startsWith(`${COOKIE}=`));
  if (!m) return null;
  // A malformed value (e.g. "grokbot_session=%") makes decodeURIComponent throw; in the VNC upgrade
  // listener that was an uncaught exception that took the whole server down. Treat it as signed out.
  try { return decodeURIComponent(m.slice(COOKIE.length + 1)) || null; } catch { return null; }
}

export function userFromCookieHeader(cookieHeader: string | undefined): User | null {
  return userFromToken(sessionTokenFromCookieHeader(cookieHeader) ?? undefined);
}

/**
 * A stable, non-secret name for a session: lets another host's cookie (app-hosts.ts) say which Bot HQ session it came
 * from, so signing out there ends it too, without ever carrying the session token itself.
 */
export const sessionRef = (token: string) => crypto.createHash('sha256').update(`session-ref:${token}`).digest('base64url').slice(0, 32);

/** Whether the session `ref` names is still signed in for that account (not signed out, not expired). */
export function sessionRefAlive(userId: string, ref: string): boolean {
  const rows = db.prepare('SELECT token FROM auth_sessions WHERE user_id=? AND expires_at>?').all(userId, now()) as { token: string }[];
  return rows.some((r) => sessionRef(r.token) === ref);
}

export const requireUser: MiddlewareHandler<AuthVars> = async (c, next) => {
  // An access token (access-tokens.ts) is judged on its own: a refused one never falls back to a cookie sent with it.
  const access = tokenFromHeader(c.req.header('authorization'));
  if (access) {
    const v = checkAccessToken(access, c.req.method, c.req.path);
    if ('error' in v) return c.json({ error: v.error }, v.status);
    c.set('user', v.user);
    return next();
  }
  const u = userFromToken(getCookie(c, COOKIE));
  if (!u) return c.json({ error: 'unauthenticated' }, 401);
  c.set('user', u);
  await next();
};

const TICKET_TTL_MS = 60_000;
const ticketSig = (body: string) => crypto.createHmac('sha256', env.sessionSecret).update(`screen-ticket:${body}`).digest('base64url');

/**
 * A one-minute pass to open one bot's screen over a WebSocket on another host than the web app's, where
 * the session cookie is not sent (see PUBLIC_WS_URL). It names the user and the bot and nothing else.
 */
export function screenTicket(userId: string, botId: string): string {
  const body = Buffer.from(JSON.stringify({ u: userId, b: botId, e: now() + TICKET_TTL_MS })).toString('base64url');
  return `${body}.${ticketSig(body)}`;
}

/** The user a screen ticket was made for, if it is genuine, unexpired and for this bot. */
export function userIdFromScreenTicket(ticket: string | null | undefined, botId: string): string | null {
  const [body, sig] = (ticket ?? '').split('.');
  if (!body || !sig) return null;
  const want = Buffer.from(ticketSig(body));
  const got = Buffer.from(sig);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  try {
    const t = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { u?: string; b?: string; e?: number };
    return t.b === botId && typeof t.u === 'string' && typeof t.e === 'number' && t.e > now() ? t.u : null;
  } catch {
    return null;
  }
}

/**
 * Key for signing in from the machine the server runs on (POST /api/auth/owner). It is derived from
 * SESSION_SECRET, so only someone who can read the server's .env can make it:
 *   printf 'owner-login' | openssl dgst -sha256 -hmac "$SESSION_SECRET" -r | cut -d' ' -f1
 */
export function isOwnerKey(given: string): boolean {
  const want = crypto.createHmac('sha256', env.sessionSecret).update('owner-login').digest();
  const got = Buffer.from(given, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
