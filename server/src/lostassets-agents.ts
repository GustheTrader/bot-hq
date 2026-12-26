import type { Context } from 'hono';
import { db } from './db.js';
import { userFromCookieHeader } from './lib/auth.js';
import { crmHeaders, lostassetsEnabled, mayOpenLostassets } from './lostassets.js';
import { guard, startWork } from './routes-launch.js';

/**
 * Gives an agent the brief for contacting somebody on a Lost Assets lead, when a person presses the button for it.
 *
 * The CRM writes the brief and leaves out the phone number, email and addresses, so the agent prepares and a person makes
 * contact. This is the one way anything about a lead gets into Bot HQ: the brief becomes a message in that agent's chat.
 * Bots still have no tool for Lost Assets.
 */

let start: typeof startWork = startWork;
export function setStartForTests(f: typeof startWork | null) { start = f ?? startWork; }

/** The person asking, when they may open Lost Assets. */
function allowed(c: Context) {
  const user = lostassetsEnabled() ? userFromCookieHeader(c.req.header('cookie')) : null;
  return user && mayOpenLostassets(user.actorId ?? user.id) ? user : null;
}

/** The agents to choose from: the person's own, without team channels and hidden ones. */
export function lostassetsAgents(c: Context): Response {
  const user = allowed(c);
  if (!user) return c.json({ error: 'Not allowed.' }, 403);
  return c.json({ agents: db.prepare("SELECT id, name FROM bots WHERE user_id=? AND COALESCE(kind,'agent') <> 'team' AND COALESCE(hidden,0)=0 ORDER BY name COLLATE NOCASE").all(user.id) });
}

const giving = new Set<string>();

export async function lostassetsHandOff(c: Context): Promise<Response> {
  const user = allowed(c);
  if (!user) return c.json({ error: 'Not allowed.' }, 403);
  // A form on another site can't send this type.
  if (!/^application\/json\b/i.test(c.req.header('content-type') ?? '')) return c.json({ error: 'Send JSON.' }, 415);
  const id = c.req.param('id') ?? '';
  if (!/^task_[a-z0-9]{1,40}$/.test(id)) return c.json({ error: 'Not found' }, 404);
  if (giving.has(id)) return c.json({ error: 'It is being handed over already.' }, 409);
  giving.add(id);
  const headers = { ...crmHeaders(user.actorId ?? user.id), 'content-type': 'application/json' };
  const crm = (path: string, init: RequestInit = {}) => fetch(`${(process.env.LOSTASSETS_URL ?? '').replace(/\/+$/, '')}/api/crm/assignments/${id}/${path}`, { ...init, headers, signal: AbortSignal.timeout(20_000) });
  try {
    const r = await crm('brief').catch(() => null);
    const got = (await r?.json().catch(() => null)) as { agentId?: string; brief?: string; error?: string } | null;
    if (!r?.ok || !got?.brief) return c.json({ error: got?.error ?? 'Lost Assets is not answering on this computer.' }, r && r.status < 500 && !r.ok ? (r.status as 400) : 502);
    return await guard(c, async () => {
      start(user.id, { botId: got.agentId, prompt: got.brief });
      // The agent has it now: a failure to note that must not invite a second try.
      const noted = await crm('handed', { method: 'POST', body: '{}' }).then((x) => x.ok, () => false);
      return c.json({ ok: true, noted });
    });
  } finally { giving.delete(id); }
}
