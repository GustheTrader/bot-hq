import { addColumn, db, now } from './db.js';
import { dueSlot, firedSlot, userWindow } from './lib/checkin-slots.js';

/**
 * Proactive check-ins for the primary bot (Grok Bot: "checks in proactively").
 * The user (or the bot, via the set_checkins tool) picks local times; at each time the
 * primary bot gets a [check-in] turn and either sends ONE concise message or stays silent.
 */

/** Longest standing instructions for check-ins. */
export const MAX_CHECKIN_INSTRUCTIONS = 2000;

let enqueueFn: ((botId: string, t: any) => void) | null = null;

export function initProactive(enqueue: (botId: string, t: any) => void) {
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

/** A check-in prompt has to stay short: eight of anything is enough to see the shape of the day. */
const MAX_LISTED = 8;
/** A check-in prompt has to stay short: no single name, title or error gets to fill it. */
const MAX_ENTRY_CHARS = 120;
/** A failure gets one short line; the bot can read the rest from the routine if it matters. */
const MAX_ERROR_CHARS = 60;

/** One line, cut to length, so a stack trace or a pasted essay cannot take over the prompt. */
const brief = (s: unknown, n = MAX_ENTRY_CHARS) => {
  const text = String(s ?? '').replace(/\s+/g, ' ').trim();
  return text.length > n ? `${text.slice(0, n - 1)}…` : text;
};

/** Say how many were left out rather than dropping them silently. */
const listed = (items: string[], total = items.length, n = MAX_LISTED) => {
  const shown = items.slice(0, n).map((i) => brief(i)).join('; ');
  return total <= Math.min(items.length, n) ? shown : `${shown}; and ${total - Math.min(items.length, n)} more`;
};

/**
 * At most `MAX_LISTED` rows plus the exact number that matched, in one query: the prompt keeps a true total without
 * reading every row. `COUNT(*) OVER ()` is evaluated before `LIMIT`, so `total` is the full count. Every caller orders
 * its rows, or the eight shown would be whichever ones the planner happened to reach first.
 */
function capped<T>(sql: string, ...params: unknown[]): { rows: T[]; total: number } {
  const rows = db.prepare(`${sql} LIMIT ${MAX_LISTED}`).all(...params) as any[];
  return { rows: rows as T[], total: (rows[0]?.total as number | undefined) ?? 0 };
}

export function fireCheckin(userId: string, silentStreak = 0, force = false) {
  const primary = db.prepare('SELECT id FROM bots WHERE user_id=? AND is_primary=1').get(userId) as any;
  if (!primary || !enqueueFn) return;
  // Don't interrupt an active conversation.
  const lastUser = db.prepare("SELECT MAX(created_at) t FROM rows WHERE bot_id IN (SELECT id FROM bots WHERE user_id=?) AND kind='message' AND json_extract(body,'$.role')='user'").get(userId) as any;
  if (!force && lastUser?.t && now() - lastUser.t < 20 * 60_000) return;

  const needsInput = capped<any>("SELECT b.name, t.title, COUNT(*) OVER () AS total FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE b.user_id=? AND t.state='needs_input' ORDER BY t.created_at, t.id", userId);
  const since = now() - 12 * 3600_000;
  const routineRuns = capped<any>("SELECT b.name bot, r.name, r.last_status, r.last_error, COUNT(*) OVER () AS total FROM routines r JOIN bots b ON b.id=r.bot_id WHERE b.user_id=? AND r.last_run_at > ? ORDER BY (r.last_status='failed') DESC, r.last_run_at DESC, r.id", userId, since);
  const pendingApprovals = capped<any>("SELECT b.name bot, a.tool, COUNT(*) OVER () AS total FROM approvals a JOIN bots b ON b.id=a.bot_id WHERE b.user_id=? AND a.status='pending' ORDER BY a.created_at, a.id", userId);
  const otherBots = capped<any>('SELECT name, label, COUNT(*) OVER () AS total FROM bots WHERE user_id=? AND is_primary=0 ORDER BY created_at, id', userId);

  const context = [
    needsInput.total ? `Tasks waiting on the user: ${listed(needsInput.rows.map((t) => `${t.title} (${t.name})`), needsInput.total)}` : 'No tasks waiting on the user.',
    pendingApprovals.total ? `Pending approvals: ${listed(pendingApprovals.rows.map((a) => `${a.bot}: ${a.tool}`), pendingApprovals.total)}` : 'No pending approvals.',
    routineRuns.total ? `Routines that ran in the last 12h: ${listed(routineRuns.rows.map((r) => `${r.name} (${r.bot})${r.last_status === 'failed' ? ` [failed: ${brief(r.last_error, MAX_ERROR_CHARS)}]` : ''}`), routineRuns.total)}` : 'No routines ran in the last 12h.',
    otherBots.total ? `Team: ${listed(otherBots.rows.map((b) => `${b.name}${b.label ? ` (${b.label})` : ''}`), otherBots.total)}` : '',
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