import type { Context } from 'hono';
import { db } from './db.js';
import { userFromCookieHeader } from './lib/auth.js';
import { crmHeaders, lostassetsEnabled, mayOpenLostassets } from './lostassets.js';
import { startWork } from './routes-launch.js';

/**
 * Gives an agent the brief for contacting somebody on a Lost Assets lead, when a person presses the button for it.
 *
 * The CRM writes the brief: the agent prepares and a person makes contact. It leaves out the phone number, email and
 * addresses and says not to look the person up, which are precautions: an agent with web tools could still search. This is the one way anything about a lead gets into Bot HQ: the brief becomes a message in that agent's chat.
 * Bots still have no tool for Lost Assets.
 */

let start: typeof startWork = startWork;
export function setStartForTests(f: typeof startWork | null) { start = f ?? startWork; }

/** The person asking, when they may open Lost Assets. */
function allowed(c: Context) {
  const user = lostassetsEnabled() ? userFromCookieHeader(c.req.header('cookie')) : null;
  return user && mayOpenLostassets(user.actorId ?? user.id) ? user : null;
}

const CHOICES = "FROM bots WHERE user_id=? AND COALESCE(kind,'agent') <> 'team' AND COALESCE(hidden,0)=0";

/** The agents to choose from: the person's own, without team channels and hidden ones. */
export function lostassetsAgents(c: Context): Response {
  const user = allowed(c);
  if (!user) return c.json({ error: 'Not allowed.' }, 403);
  return c.json({ agents: db.prepare(`SELECT id, name ${CHOICES} ORDER BY name COLLATE NOCASE`).all(user.id) });
}

export async function lostassetsHandOff(c: Context): Promise<Response> {
  const user = allowed(c);
  if (!user) return c.json({ error: 'Not allowed.' }, 403);
  // A form on another site can't send this type.
  if (!/^application\/json\b/i.test(c.req.header('content-type') ?? '')) return c.json({ error: 'Send JSON.' }, 415);
  const id = c.req.param('id') ?? '';
  if (!/^task_[a-z0-9]{1,40}$/.test(id)) return c.json({ error: 'Not found' }, 404);
  const headers = { ...crmHeaders(user.actorId ?? user.id), 'content-type': 'application/json' };
  const crm = async (path: string, init: RequestInit = {}) => {
    const r = await fetch(`${(process.env.LOSTASSETS_URL ?? '').replace(/\/+$/, '')}/api/crm/assignments/${id}/${path}`, { ...init, headers, signal: AbortSignal.timeout(20_000) }).catch(() => null);
    return { ok: !!r?.ok, status: r && r.status >= 400 && r.status < 500 ? (r.status as 400) : (502 as const), body: (await r?.json().catch(() => null)) as { agentId?: string; brief?: string; error?: string } | null };
  };
  const refused = (r: Awaited<ReturnType<typeof crm>>) => c.json({ error: r.body?.error ?? 'Lost Assets is not answering on this computer.' }, r.status);
  const got = await crm('brief');
  if (!got.ok || typeof got.body?.brief !== 'string' || !got.body.brief.trim()) return refused(got);
  // Checked again: the agent may have been hidden or removed since it was assigned.
  if (!db.prepare(`SELECT 1 ${CHOICES} AND id=?`).get(user.id, got.body.agentId ?? '')) return c.json({ error: 'That agent is not available any more. Call this off and assign it again.' }, 409);
  // First the CRM marks it as given, which it does once for each assignment, so no retry can hand it over twice.
  const claimed = await crm('handed', { method: 'POST', body: '{}' });
  if (!claimed.ok) return refused(claimed);
  const { agentId, brief } = got.body;
  try { start(user.id, { botId: agentId, prompt: brief }); } catch (e) {
    console.error('[lost-assets] a brief was marked as given but not handed over:', (e as Error).message);
    return c.json({ error: 'The agent did not get the brief. Call this off and assign it again.' }, 500);
  }
  return c.json({ ok: true });
}
