import type { Context } from 'hono';
import { db } from './db.js';
import { ownsComputer } from './computer-owner.js';
import { userFromCookieHeader } from './lib/auth.js';
import { forwardTo } from './buildflow.js';
import { kickLostassetsResearch } from './lostassets-research.js';

/**
 * Lost Assets: the asset recovery dashboard (GustheTrader/LostAssets, its hosted/server.mjs) running on this computer
 * (LOSTASSETS_URL, e.g. http://127.0.0.1:3420). Bot HQ serves it under /lostassets/ behind its own sign-in.
 *
 * Its records name people with their home addresses, so unlike the other Biz Apps a Bot HQ sign-in is not enough: only
 * the computer's owner, and accounts named in LOSTASSETS_ALLOWED_EMAILS, may open it. Nothing in it is public. The app
 * answers only requests that carry LOSTASSETS_KEY, which Bot HQ adds here; Bot HQ's cookies never reach it. Its CRM is
 * told who is signed in, and its research queue is worked through by lostassets-research.ts.
 * Setup: docs/LOST-ASSETS.md.
 */

const lostassetsUrl = () => (process.env.LOSTASSETS_URL ?? '').replace(/\/+$/, '');
export const lostassetsEnabled = () => !!lostassetsUrl();

/** Asked of the person signed in (a team member's own id, never the workspace owner's they act in). */
export function mayOpenLostassets(personId: string): boolean {
  if (ownsComputer(personId)) return true;
  const list = (process.env.LOSTASSETS_ALLOWED_EMAILS ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (!list.length) return false;
  const row = db.prepare('SELECT email FROM users WHERE id=?').get(personId) as { email?: string } | undefined;
  return !!row?.email && list.includes(row.email.trim().toLowerCase());
}

/** What the app wants from Bot HQ on each request: the key, and who is asking. */
export function crmHeaders(personId: string): Record<string, string> {
  const person = db.prepare('SELECT name, email FROM users WHERE id=?').get(personId) as { name?: string; email?: string } | undefined;
  return { 'x-lostassets-key': process.env.LOSTASSETS_KEY ?? '', 'x-lostassets-user': encodeURIComponent([...(person?.name || person?.email || '')].slice(0, 80).join('')) };
}

const page = (text: string) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Lost Assets</title><body style="font:15px system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;color:#e5e5e5;background:#071326"><p>${text} <a style="color:#7dd3fc" href="/" target="_top">Go to Bot HQ</a></p></body>`;
const DROP_REQ = new Set(['host', 'cookie', 'authorization', 'x-api-key', 'x-actor', 'connection', 'content-length', 'accept-encoding']);

export async function proxyLostassets(c: Context): Promise<Response> {
  if (!lostassetsEnabled()) return c.json({ error: 'Lost Assets is not connected.' }, 404);
  const path = new URL(c.req.url).pathname.replace(/^\/lostassets/, '') || '/';
  // Plain paths only: no dot segments, and no encoded slashes, backslashes or dots.
  if (/(^|\/)\.\.?(\/|$)/.test(path) || path.includes('\\') || /%2f|%5c|%2e/i.test(path)) return c.json({ error: 'Not found' }, 404);
  const user = userFromCookieHeader(c.req.header('cookie'));
  const api = path.startsWith('/api/');
  if (!user) return api ? c.json({ error: 'Sign in to Bot HQ first.' }, 401) : c.html(page('Sign in to Bot HQ first, then open Lost Assets from its sidebar.'), 401);
  if (!mayOpenLostassets(user.actorId ?? user.id)) {
    const why = 'Lost Assets holds people’s names and addresses, so only the owner and the accounts the owner allows can open it.';
    return api ? c.json({ error: why }, 403) : c.html(page(why), 403);
  }
  const headers = new Headers();
  c.req.raw.headers.forEach((v, k) => { if (!DROP_REQ.has(k.toLowerCase()) && !/^x-lostassets-/i.test(k)) headers.set(k, v); });
  for (const [k, v] of Object.entries(crmHeaders(user.actorId ?? user.id))) headers.set(k, v);
  const res = await forwardTo(c, lostassetsUrl(), path, headers, '/lostassets', 'Lost Assets');
  if (path === '/api/crm/research' && c.req.method === 'POST' && res.ok) kickLostassetsResearch();
  // People's records must not stay in any cache, whatever the app says. Its scripts and styles may.
  if (!path.startsWith('/assets/')) res.headers.set('cache-control', 'no-store');
  return res;
}

/** For the sidebar: show the page only to people who can open it. */
export function lostassetsAccess(c: Context): Response {
  const user = userFromCookieHeader(c.req.header('cookie'));
  return c.json({ allowed: lostassetsEnabled() && !!user && mayOpenLostassets(user.actorId ?? user.id) });
}
