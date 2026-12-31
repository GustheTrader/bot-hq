import { addColumn, db, now } from './db.js';
import { dueSlot, firedSlot, userWindow } from './lib/checkin-slots.js';
import type { TurnEnd } from './agent/loop.js';

/**
 * Proactive check-ins for the primary bot (Grok Bot: "checks in proactively").
 * The user (or the bot, via the set_checkins tool) picks local times; at each time the
 * primary bot gets a [check-in] turn and either sends ONE concise message or stays silent.
 */

/** Longest standing instructions for check-ins. */
export const MAX_CHECKIN_INSTRUCTIONS = 2000;

let enqueueFn: ((botId: string, t: any) => void) | null = null;

/**
 * Registers `noteCheckinTurn` on the turn-end hook. Passed in rather than imported so `tools.ts` can import this
 * module without an import cycle (`loop` -> `tools` -> here), and so a test can watch the registration happen.
 */
export type SubscribeTurns = (fn: (e: Pick<TurnEnd, 'botId' | 'trigger' | 'outcome' | 'replies'>) => void) => () => void;

export function initProactive(enqueue: (botId: string, t: any) => void, subscribe: SubscribeTurns) {
  db.exec(`CREATE TABLE IF NOT EXISTS proactivity (
    user_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    times TEXT NOT NULL DEFAULT '["09:00","16:30"]',
    timezone TEXT NOT NULL DEFAULT 'UTC',
    last_fired TEXT,
    silent_streak INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`);
  // The user's standing instructions for messages the bot starts itself: what to raise, what to skip, tone.
  addColumn('proactivity', 'instructions', "TEXT NOT NULL DEFAULT ''");
  enqueueFn = enqueue;
  subscribe(noteCheckinTurn);
  setInterval(tick, 60_000).unref();
  tick(); // a check-in whose time passed while Bot HQ was stopped is due now, not in a minute
  console.log(`[proactive] ${(db.prepare('SELECT COUNT(*) n FROM proactivity WHERE enabled=1').get() as any).n} user(s) with check-ins`);
}

export function getCheckins(userId: string) {
  const r = db.prepare('SELECT * FROM proactivity WHERE user_id=?').get(userId) as any;
  return r ? { enabled: !!r.enabled, times: JSON.parse(r.times) as string[], timezone: r.timezone, instructions: (r.instructions ?? '') as string } : { enabled: false, times: ['09:00', '16:30'], timezone: 'UTC', instructions: '' };
}

/** 24-hour "HH:MM", the only form the tick compares against a local clock. */
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_TIMES = 6;

/**
 * Refuses what it cannot store rather than dropping it: a bot asking for "9:00" used to be told the change
 * worked, while the filtered-out time left check-ins enabled with nothing to fire them (see MAX_TIMES too).
 * The caller (the set_checkins tool) turns the thrown message into the bot's answer.
 */
export function setCheckins(userId: string, p: { enabled?: boolean; times?: string[]; timezone?: string; instructions?: string }) {
  const cur = getCheckins(userId);
  const wanted = p.times ?? cur.times;
  if (!Array.isArray(wanted)) throw new Error('Check-in times must be a list of "HH:MM" strings. Nothing was changed.');
  const bad = wanted.filter((t) => typeof t !== 'string' || !TIME_RE.test(t));
  if (bad.length) {
    const shown = bad.slice(0, 3).map((t) => JSON.stringify(t)).join(', ');
    throw new Error(`Check-in times are "HH:MM" on a 24-hour clock, e.g. 09:00 or 16:30 — not ${shown}. Nothing was changed.`);
  }
  // Count distinct times: seven copies of 09:00 is one check-in a day, not seven.
  const times = [...new Set(wanted)];
  if (times.length > MAX_TIMES) {
    throw new Error(`At most ${MAX_TIMES} check-ins a day — that would be ${times.length}. Nothing was changed.`);
  }
  if (times.length === 0 && (p.enabled ?? cur.enabled)) {
    throw new Error('Check-ins need at least one time. Set times, or turn check-ins off instead. Nothing was changed.');
  }
  const tz = p.timezone ?? cur.timezone;
  new Intl.DateTimeFormat('en-US', { timeZone: tz }); // throws on a bad zone
  const instructions = p.instructions === undefined ? cur.instructions : p.instructions;
  if (typeof instructions !== 'string') throw new Error('Instructions must be text.');
  if (instructions.trim().length > MAX_CHECKIN_INSTRUCTIONS) throw new Error(`Instructions can be at most ${MAX_CHECKIN_INSTRUCTIONS} characters.`);
  db.prepare(`INSERT INTO proactivity(user_id,enabled,times,timezone,instructions,updated_at) VALUES (?,?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET enabled=excluded.enabled, times=excluded.times, timezone=excluded.timezone, instructions=excluded.instructions, updated_at=excluded.updated_at`)
    .run(userId, (p.enabled ?? cur.enabled) ? 1 : 0, JSON.stringify(times), tz, instructions.trim(), now());
  return getCheckins(userId);
}

/**
 * A check-in turn ended, so the streak is one longer or back to zero.
 *
 * Nothing called `noteCheckinOutcome` before this, so `silent_streak` stayed at 0 and the prompt never reached
 * "you have stayed silent several times in a row". Only a turn that ran to the end counts: one that failed,
 * was stopped, or never ran says nothing about whether the bot chose to stay quiet.
 */
export function noteCheckinTurn(e: Pick<TurnEnd, 'botId' | 'trigger' | 'outcome' | 'replies'>) {
  if (e.trigger.type !== 'system' || !e.trigger.text.startsWith('[check-in]')) return;
  if (e.outcome !== 'completed') return;
  // No is_primary check: a check-in that already ran still belongs to the person whose bot ran it, even if they
  // have switched primary bots since.
  const owner = db.prepare('SELECT user_id FROM bots WHERE id=?').get(e.botId) as { user_id?: string } | undefined;
  if (!owner?.user_id) return;
  noteCheckinOutcome(owner.user_id, e.replies.length > 0);
}

/** Record whether the last check-in produced a message (used to back off when the bot keeps staying silent). */
export function noteCheckinOutcome(userId: string, sentMessage: boolean) {
  db.prepare('UPDATE proactivity SET silent_streak = CASE WHEN ? THEN 0 ELSE silent_streak + 1 END WHERE user_id=?').run(sentMessage ? 1 : 0, userId);
}

function localParts(tz: string) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
}

/**
 * How late a tick may be and still fire: one minute of ticking plus a slow loop. The window widens with the time
 * since the last tick (up to `MAX_CATCH_UP_MIN`), because the ticker only runs while the process does — a machine
 * that slept straight through 09:00 comes back with a tick hours late, and the check-in would otherwise be lost
 * for the day. A slot already fired today never fires twice, so a wide window cannot duplicate a check-in.
 */
let lastTickAt: number | null = null;

function tick() {
  if (!enqueueFn) return;
  const startedAt = Date.now();
  const elapsed = lastTickAt === null ? null : (startedAt - lastTickAt) / 60_000;
  lastTickAt = startedAt;
  const rows = db.prepare('SELECT * FROM proactivity WHERE enabled=1').all() as any[];
  for (const r of rows) {
    try {
      const { date, hm } = localParts(r.timezone);
      const times: string[] = JSON.parse(r.times);
      const fired = firedSlot(r.last_fired, date);
      const window = userWindow(elapsed, fired, hm);
      const slot = dueSlot(times, hm, window, fired);
      if (!slot) continue;
      const key = `${date} ${slot}`;
      db.prepare('UPDATE proactivity SET last_fired=? WHERE user_id=?').run(key, r.user_id);
      fireCheckin(r.user_id, r.silent_streak);
    } catch (e) {
      console.warn('[proactive] tick failed for', r.user_id, (e as Error).message);
    }
  }
}

export function fireCheckin(userId: string, silentStreak = 0, force = false) {
  const primary = db.prepare('SELECT id FROM bots WHERE user_id=? AND is_primary=1').get(userId) as any;
  if (!primary || !enqueueFn) return;
  // Don't interrupt an active conversation.
  const lastUser = db.prepare("SELECT MAX(created_at) t FROM rows WHERE bot_id IN (SELECT id FROM bots WHERE user_id=?) AND kind='message' AND json_extract(body,'$.role')='user'").get(userId) as any;
  if (!force && lastUser?.t && now() - lastUser.t < 20 * 60_000) return;

  const needsInput = db.prepare("SELECT b.name, t.title FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE b.user_id=? AND t.state='needs_input' LIMIT 10").all(userId) as any[];
  const since = now() - 12 * 3600_000;
  const routineRuns = db.prepare("SELECT b.name bot, r.name, r.last_status, r.last_error FROM routines r JOIN bots b ON b.id=r.bot_id WHERE b.user_id=? AND r.last_run_at > ?").all(userId, since) as any[];
  const pendingApprovals = db.prepare("SELECT b.name bot, a.tool FROM approvals a JOIN bots b ON b.id=a.bot_id WHERE b.user_id=? AND a.status='pending'").all(userId) as any[];
  const otherBots = db.prepare("SELECT name, label FROM bots WHERE user_id=? AND is_primary=0").all(userId) as any[];

  const context = [
    needsInput.length ? `Tasks waiting on the user: ${needsInput.map((t) => `${t.title} (${t.name})`).join('; ')}` : 'No tasks waiting on the user.',
    pendingApprovals.length ? `Pending approvals: ${pendingApprovals.map((a) => `${a.bot}: ${a.tool}`).join('; ')}` : 'No pending approvals.',
    routineRuns.length ? `Routines that ran in the last 12h: ${routineRuns.map((r) => `${r.name} (${r.bot})${r.last_status === 'failed' ? ` [failed: ${r.last_error}]` : ''}`).join('; ')}` : 'No routines ran in the last 12h.',
    otherBots.length ? `Team: ${otherBots.map((b) => `${b.name}${b.label ? ` (${b.label})` : ''}`).join(', ')}` : '',
  ].filter(Boolean).join('\n');

  const { instructions } = getCheckins(userId);

  enqueueFn(primary.id, {
    type: 'system',
    text:
      `[check-in] Scheduled proactive check-in. Look at what's going on (use connected apps like calendar or email if useful, read your memories, check on other Bots if needed). ` +
      `If there is something genuinely useful to tell the user (a decision they owe, something that changed, today's schedule, a finished result), send ONE short message. ` +
      `If not, call stay_silent and send nothing.${silentStreak >= 3 ? ' You have stayed silent several times in a row; that is fine.' : ''}` +
      `${instructions ? `\n\nThe user's standing instructions for messages you start yourself (follow them on what to raise, what to skip and tone):\n${instructions}\n` : ''}\n${context}`,
  });
}
