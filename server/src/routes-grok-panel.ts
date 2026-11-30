import { Hono } from 'hono';
import { db, now } from './db.js';
import './grok-db.js';
import { requireUser, type AuthVars } from './lib/auth.js';

/**
 * Read-only panel for the Grok Bot bridge: what each job asked, what the bot replied, what callbacks were
 * delivered and what the bridge refused. It reads the same tables the bridge writes and nothing else — no
 * key, no environment dump, no callback or webhook call — and only the owner of the bridge can open it.
 *
 * What this deliberately does NOT claim: there is no per-step trace (a job carries a step count and a
 * last-step label, not a log), and chat rows are not tagged with a job id, so messages are listed in
 * time order rather than attached to the job they belong to. The response says so in `limitations`.
 */
export const grokPanelApi = new Hono<AuthVars>();

grokPanelApi.use('/*', requireUser);

const BRIEF_MAX = 4000;
const MESSAGE_MAX = 2000;
const CALLBACK_MAX = 600;

const page = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.trunc(n), 200) : fallback;
};

/** Enough of an address to show where a request came from, never a full client IP. */
export function maskIp(ip: string | null | undefined): string | null {
  if (!ip) return null;
  if (ip.includes(':')) return `${ip.split(':').slice(0, 2).join(':')}::`;
  const parts = ip.split('.');
  return parts.length === 4 ? `${parts[0]}.${parts[1]}.x.x` : 'x.x.x.x';
}

/** The bridge belongs to one person: the account named by GROK_INTEGRATION_USER_ID. */
export function bridgeOwner(userId: string): boolean {
  const owner = process.env.GROK_INTEGRATION_USER_ID;
  return !!owner && owner === userId;
}

const LIMITATIONS = {
  stepTrace: 'Jobs record a step count and a last-step label only. There is no per-step log, per-step timing, token count or cost.',
  messageLink: 'Chat rows are not tagged with a job id, so messages are one time-ordered list rather than an exchange per job.',
  callbacks: 'Callback text is an excerpt; delivery is at least once, so a receiver may see the same task id twice.',
};

grokPanelApi.get('/transcript', (c) => {
  if (!process.env.GROK_INTEGRATION_USER_ID) return c.json({ error: 'The Grok Bot bridge is not configured on this server.' }, 404);
  const user = c.get('user');
  // A workspace member's session carries the owner's id in `id`; `actorId` is the person who signed in,
  // so the bridge stays with that one account instead of opening to everyone on the workspace.
  const actor = user.actorId ?? user.id;
  if (!bridgeOwner(actor)) return c.json({ error: 'Only the owner of the Grok Bot bridge can see this.' }, 403);
  const limit = page(c.req.query('limit'), 50);

  const jobs = db
    .prepare(
      `SELECT id, bot_id, title, status, source_ref, created_at, started_at, finished_at, steps, last_step,
              final_reply, end_reason, substr(coalesce(pending_text,''),1,?) AS brief
         FROM grok_jobs WHERE user_id=? ORDER BY created_at DESC LIMIT ?`,
    )
    .all(BRIEF_MAX, actor, limit) as any[];

  const callbacks = db.prepare(
    `SELECT id, job_id, event, status, attempts, created_at, delivered_at, dead_at, substr(message,1,?) AS message
       FROM grok_outbox WHERE job_id IN (SELECT id FROM grok_jobs WHERE user_id=?) ORDER BY id`,
  ).all(CALLBACK_MAX, actor) as any[];

  const audit = db
    .prepare(
      `SELECT at, ip, method, route, status, reason, bot_id, substr(coalesce(source_ref,''),1,120) AS source_ref
         FROM grok_audit WHERE route LIKE '/api/integrations/grok%' ORDER BY at DESC LIMIT ?`,
    )
    .all(limit * 2) as any[];

  const rows = db
    .prepare(
      `SELECT bot_id, seq, created_at, substr(body,1,8000) AS body FROM rows
        WHERE bot_id IN (SELECT id FROM bots WHERE user_id=?) AND body LIKE '%"grok-bot"%'
        ORDER BY created_at DESC LIMIT ?`,
    )
    .all(actor, limit) as any[];

  const messages = rows.flatMap((r) => {
    let b: any;
    try {
      b = JSON.parse(r.body);
    } catch {
      return [];
    }
    if (b?.from?.id !== 'grok-bot') return [];
    const text = typeof b.text === 'string' ? b.text : '';
    return [{ at: r.created_at, botId: r.bot_id, seq: r.seq, text: text.slice(0, MESSAGE_MAX) }];
  });

  const byJob = new Map<string, any[]>();
  for (const cb of callbacks) byJob.set(cb.job_id, [...(byJob.get(cb.job_id) ?? []), cb]);

  return c.json(
    {
      generatedAt: now(),
      jobs: jobs.map((j) => ({ ...j, callbacks: byJob.get(j.id) ?? [] })),
      messages,
      audit: audit.map((a) => ({ ...a, ip: maskIp(a.ip) })),
      counts: { jobs: jobs.length, messages: messages.length, audit: audit.length },
      limitations: LIMITATIONS,
    },
    200,
  );
});
