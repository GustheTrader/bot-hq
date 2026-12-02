import type { Context } from 'hono';
import { userFromCookieHeader } from './lib/auth.js';
import { forwardTo, type ProxyVia } from './buildflow.js';

/**
 * Home Service Team: the Sierra Home Pros operations app (GustheTrader/SierraHomePro) running on this computer
 * (HOMESERVICE_URL, e.g. http://127.0.0.1:3410). Bot HQ serves it under /homeservice/ behind its own sign-in,
 * shown as a sub page of Build-flow.
 *
 * The app itself has no accounts, so Bot HQ's sign-in is its lock: every API call needs a Bot HQ session.
 * Public on purpose: a homeowner's temporary preview link (the page with ?clientPreview=, its page assets, and
 * the read-only view API, which strips internal money figures). Bot HQ's cookies never reach the app.
 */

export const homeserviceUrl = () => (process.env.HOMESERVICE_URL ?? '').replace(/\/+$/, '');
export const homeserviceEnabled = () => !!homeserviceUrl();

const SIGN_IN_FIRST = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Home Service Team</title><body style="font:15px system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;color:#20313b;background:#f7f5f0"><p>Sign in to Bot HQ first, then open Home Service Team from its sidebar. <a href="/" target="_top">Go to Bot HQ</a></p></body>';
const PUBLIC_ALWAYS = /^\/(assets\/|api\/client-preview\/view\/[^/]+$|favicon)/;
const DROP_REQ = new Set(['host', 'cookie', 'authorization', 'x-api-key', 'x-actor', 'connection', 'content-length', 'accept-encoding']);

export async function proxyHomeservice(c: Context, via?: ProxyVia): Promise<Response> {
  if (!homeserviceEnabled()) return c.json({ error: 'Home Service Team is not connected.' }, 404);
  const url = new URL(c.req.url);
  const path = url.pathname.replace(/^\/homeservice/, '') || '/';
  // Plain paths only: no dot segments, and no encoded slashes, backslashes or dots.
  if (/(^|\/)\.\.?(\/|$)/.test(path) || path.includes('\\') || /%2f|%5c|%2e/i.test(path)) return c.json({ error: 'Not found' }, 404);
  // Public paths are for reading only; any write needs a session.
  const reading = c.req.method === 'GET' || c.req.method === 'HEAD';
  const preview = reading && (path === '/' || path === '/index.html') && url.searchParams.has('clientPreview');
  const signedIn = via ? !!via.user : !!userFromCookieHeader(c.req.header('cookie'));
  if (!((reading && PUBLIC_ALWAYS.test(path)) || preview) && !signedIn) {
    return path.startsWith('/api/') ? c.json({ error: 'unauthenticated' }, 401) : c.html(via ? SIGN_IN_FIRST.replace('href="/"', `href="${via.home}"`) : SIGN_IN_FIRST, 401);
  }
  const headers = new Headers();
  c.req.raw.headers.forEach((v, k) => { if (!DROP_REQ.has(k.toLowerCase())) headers.set(k, v); });
  return forwardTo(c, homeserviceUrl(), path, headers, '/homeservice', 'Home Service Team', via ? { frameAncestors: via.frameAncestors } : {});
}
