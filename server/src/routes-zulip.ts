import { Hono } from 'hono';
import { db } from './db.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { ZulipError, openTeamChat, zulipConfig } from './zulip.js';

/**
 * /api/zulip: the Teams page's Team chat tab.
 *   GET /        whether team chat is set up, and its address
 *   GET /open?team=<id>   a page that signs the person in to Zulip and opens that team's channel (loaded in the tab's
 *                         frame, or in a new tab). Team chat accounts follow the person signed in to Bot HQ.
 */
export const zulipApi = new Hono<AuthVars>();
zulipApi.use('*', requireUser);

zulipApi.get('/', (c) => {
  const cfg = zulipConfig();
  return c.json({ enabled: !!cfg, url: cfg?.url ?? null });
});

zulipApi.get('/open', async (c) => {
  const cfg = zulipConfig();
  const page = (msg: string, status: 403 | 404 | 502) =>
    c.html(`<!doctype html><meta charset="utf-8"><body style="font:14px system-ui;color:#888;display:grid;place-items:center;height:100vh;margin:0">${msg.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`)}</body>`, status);
  // This GET makes Zulip accounts and subscriptions, so it only answers Bot HQ's own pages (the tab's frame, its link).
  if (c.req.header('sec-fetch-site') === 'cross-site') return page('Open team chat from the Teams page in Bot HQ.', 403);
  if (!cfg) return page('Team chat is not set up on this server.', 404);
  const user = c.get('user');
  const teamId = c.req.query('team') ?? '';
  const team = db.prepare("SELECT id FROM bots WHERE id=? AND user_id=? AND kind='team'").get(teamId, user.id);
  if (!team) return page('No such team.', 404);
  if (!user.email?.includes('@')) return page('Your account has no email address, so it cannot join team chat.', 404);
  try {
    const html = await openTeamChat(cfg, teamId, { email: user.email, name: user.name });
    c.header('Cache-Control', 'no-store');
    return c.html(html);
  } catch (e) {
    console.warn(`[zulip] open ${teamId}: ${(e as Error).message}`);
    if (e instanceof ZulipError && (e.status === 403 || e.status === 404)) return page(e.message, 404);
    return page('Team chat could not be opened right now. Try again in a minute.', 502);
  }
});
