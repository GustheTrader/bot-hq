import { db, now } from './db.js';
import { hub } from './lib/hub.js';
import type { BackupParts, Bot, LiveState, Row, RowBody, RowKind, Routine, Task } from './types.js';
import { Cron } from 'croner';

// ---------- bots ----------

export function toBot(r: any): Bot {
  let lastPreview: string | null = null;
  // The newest row may be corrupt (a hand edit, a half-written migration): skip it rather than fail the bot list,
  // which is what every screen loads first.
  const recent = db
    .prepare("SELECT body, created_at FROM rows WHERE bot_id=? AND generation=? AND kind IN ('message','card','event') ORDER BY seq DESC LIMIT 5")
    .all(r.id, r.generation) as any[];
  let lastAt: number | null = null;
  for (const raw of recent) {
    let body: RowBody;
    try {
      const v = JSON.parse(raw.body);
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      body = v as RowBody;
    } catch {
      continue;
    }
    const b = body;
    lastPreview =
      b.type === 'message' ? b.text : b.type === 'card' ? (b.card === 'approval' ? `Waiting for you: ${b.title}` : b.card === 'question' ? b.question : b.card === 'connect' ? `Connect ${b.toolkitName}` : 'Draft') : b.type === 'event' ? b.text : null;
    lastAt = raw.created_at ?? null;
    break;
  }
  return {
    id: r.id,
    spaceId: r.space_id ?? null,
    name: r.name,
    label: r.label,
    description: r.description,
    instructions: r.instructions,
    avatarShape: r.avatar_shape,
    avatarImage: r.avatar_image ?? null,
    avatarColor: r.avatar_color,
    mode: r.mode,
    isPrimary: !!r.is_primary,
    central: !!r.central,
    piDurable: !!r.pi_durable,
    kind: r.kind === 'team' ? 'team' : 'agent',
    memberCount: r.kind === 'team' ? (db.prepare('SELECT COUNT(*) n FROM team_members WHERE team_id=?').get(r.id) as any).n : undefined,
    pinned: !!r.pinned,
    effort: r.effort,
    voice: r.voice ?? 'luna',
    voiceSpeed: r.voice_speed ?? 1,
    voiceLanguage: r.voice_language ?? 'auto',
    voiceEngine: r.voice_engine ?? 'auto',
    model: r.model ?? null,
    provider: r.provider ?? null,
    harness: r.harness ?? 'hermes',
    harnessModel: r.harness_model ?? null,
    codeMode: !!r.code_mode,
    generation: r.generation,
    unread: r.unread,
    lastPreview: lastPreview ? lastPreview.slice(0, 140) : null,
    lastActivityAt: lastAt ?? r.updated_at,
    createdAt: r.created_at,
  };
}

export const getBotRow = (id: string) => db.prepare('SELECT * FROM bots WHERE id=?').get(id) as any;
export const getBot = (id: string) => {
  const r = getBotRow(id);
  return r ? toBot(r) : null;
};
export const listBots = (userId: string) =>
  (db.prepare('SELECT * FROM bots WHERE user_id=? AND COALESCE(hidden,0)=0 ORDER BY is_primary DESC, created_at ASC').all(userId) as any[]).map(toBot);

export function emitBot(botId: string) {
  const r = getBotRow(botId);
  if (r) hub.emit(r.user_id, { type: 'bot', bot: toBot(r) });
}

// ---------- rows ----------

function toRow(r: any): Row | null {
  // A row whose body is not JSON (a hand edit, a half-written migration) must not take the whole thread down:
  // one bad row would make every read of the conversation throw, with no way to see the rest or delete it.
  let body: unknown;
  try {
    body = JSON.parse(r.body);
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  return { botId: r.bot_id, generation: r.generation, seq: r.seq, updatedSeq: r.updated_seq, kind: r.kind, body: body as Row['body'], createdAt: r.created_at };
}

function bumpRev(botId: string): number {
  db.prepare('UPDATE bots SET rev = rev + 1, updated_at=? WHERE id=?').run(now(), botId);
  return (db.prepare('SELECT rev FROM bots WHERE id=?').get(botId) as any).rev;
}

/** Append a new row. Returns its seq. */
export function appendRow(botId: string, kind: RowKind, body: RowBody): Row {
  const tx = db.transaction(() => {
    const b = db.prepare('SELECT user_id, generation, next_seq FROM bots WHERE id=?').get(botId) as any;
    const seq = b.next_seq;
    db.prepare('UPDATE bots SET next_seq = next_seq + 1 WHERE id=?').run(botId);
    const rev = bumpRev(botId);
    const t = now();
    db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)').run(botId, b.generation, seq, rev, kind, JSON.stringify(body), t);
    return { userId: b.user_id as string, row: { botId, generation: b.generation, seq, updatedSeq: rev, kind, body, createdAt: t } as Row };
  });
  const { userId, row } = tx();
  hub.emit(userId, { type: 'rows', botId, generation: row.generation, rows: [row] });
  return row;
}

/** Rewrite an existing row's body (e.g. streaming text, card status). */
export function updateRow(botId: string, seq: number, body: RowBody): Row | null {
  const tx = db.transaction(() => {
    const b = db.prepare('SELECT user_id, generation FROM bots WHERE id=?').get(botId) as any;
    const existing = db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? AND seq=?').get(botId, b.generation, seq) as any;
    if (!existing) return null;
    const rev = bumpRev(botId);
    db.prepare('UPDATE rows SET body=?, updated_seq=? WHERE bot_id=? AND generation=? AND seq=?').run(JSON.stringify(body), rev, botId, b.generation, seq);
    return { userId: b.user_id as string, row: { ...(toRow(existing) ?? { botId, generation: b.generation, seq, kind: existing.kind, body, updatedSeq: rev, createdAt: existing.created_at }), body, updatedSeq: rev } as Row };
  });
  const res = tx();
  if (!res) return null;
  hub.emit(res.userId, { type: 'rows', botId, generation: res.row.generation, rows: [res.row] });
  return res.row;
}

export function getRow(botId: string, seq: number): Row | null {
  const b = getBotRow(botId);
  const r = db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? AND seq=?').get(botId, b.generation, seq);
  return r ? toRow(r) : null;
}

export function listRows(botId: string, opts: { beforeSeq?: number; limit?: number; afterRev?: number } = {}): Row[] {
  const b = getBotRow(botId);
  if (!b) return [];
  if (opts.afterRev !== undefined) {
    return (db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? AND updated_seq>? ORDER BY seq ASC').all(botId, b.generation, opts.afterRev) as any[]).map(toRow).filter((r): r is Row => r !== null);
  }
  // A query string is not a number: `limit=-5` used to reach SQLite as LIMIT -5, which means no limit
  // at all, and `limit=abc` reached it as NaN, which made better-sqlite3 throw. A missing, unusable or
  // non-positive page size now gets the default; anything else is clamped to 1..500.
  const pageSize = (v: number | undefined) => {
    if (typeof v !== 'number' || Number.isNaN(v) || v <= 0) return 200;
    return Math.min(Math.max(Math.trunc(v), 1), 500);
  };
  const limit = pageSize(opts.limit);
  const cursor = typeof opts.beforeSeq === 'number' && Number.isFinite(opts.beforeSeq) && opts.beforeSeq > 0 ? Math.trunc(opts.beforeSeq) : undefined;
  // Ask for a page, and keep asking past corrupt rows until the page is full or the history runs out: filtering
  // after LIMIT would otherwise answer an empty page while older good rows still exist, and the transcript reads
  // an empty page as the end of the thread. Bounded, so a thread made only of corrupt rows cannot spin.
  const descBefore = db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? AND seq<? ORDER BY seq DESC LIMIT ?');
  const descNewest = db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? ORDER BY seq DESC LIMIT ?');
  const pages: Row[][] = [];
  let at = cursor;
  for (let batch = 0; batch < 10; batch++) {
    const want = limit - pages.reduce((n, p) => n + p.length, 0);
    if (want <= 0) break;
    const rows = (at ? descBefore.all(botId, b.generation, at, want) : descNewest.all(botId, b.generation, want)) as any[];
    if (!rows.length) break;
    at = rows[rows.length - 1].seq;
    const ok = rows.reverse().map(toRow).filter((r): r is Row => r !== null);
    pages.unshift(ok);
  }
  return pages.flat();
}

export function clearConversation(botId: string) {
  const b = getBotRow(botId);
  db.prepare('UPDATE bots SET generation = generation + 1, next_seq = 1 WHERE id=?').run(botId);
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(botId);
  hub.emit(b.user_id, { type: 'cleared', botId, generation: b.generation + 1 });
}

// ---------- LLM history (Responses API input items) ----------

export function loadHistory(botId: string): any[] {
  const b = getBotRow(botId);
  return (db.prepare('SELECT item FROM llm_items WHERE bot_id=? AND generation=? ORDER BY idx ASC').all(botId, b.generation) as any[]).map((r) => JSON.parse(r.item));
}

export function appendHistory(botId: string, items: any[]) {
  if (!items.length) return;
  const b = getBotRow(botId);
  const start = ((db.prepare('SELECT MAX(idx) m FROM llm_items WHERE bot_id=? AND generation=?').get(botId, b.generation) as any).m ?? -1) + 1;
  const ins = db.prepare('INSERT INTO llm_items(bot_id,generation,idx,item) VALUES (?,?,?,?)');
  db.transaction(() => items.forEach((it, i) => ins.run(botId, b.generation, start + i, JSON.stringify(it))))();
}

// ---------- live state ----------

const live = new Map<string, LiveState>();

export function getLive(botId: string): LiveState {
  return live.get(botId) ?? { botId, isRunning: false, activity: null, awaiting: null, startedAt: null };
}

export function setLive(botId: string, patch: Partial<LiveState>) {
  const next = { ...getLive(botId), ...patch, botId };
  live.set(botId, next);
  const b = getBotRow(botId);
  if (b) hub.emit(b.user_id, { type: 'live', state: next });
}

/**
 * The bot asked a question with ask_user and its turn is over. Without this the bot reads as idle everywhere
 * except inside its own chat, because the turn-end reset clears `awaiting`.
 */
export function setPendingQuestion(botId: string, q: { seq: number; question: string; options: string[] }) {
  const t = now();
  setLive(botId, { isRunning: false, activity: { kind: 'waiting_for_you', since: t }, awaiting: { reason: q.question, since: t }, question: q });
}

/** The question was answered or skipped. Only clears the waiting state if it is still that same question. */
export function clearPendingQuestion(botId: string, seq: number) {
  const cur = getLive(botId);
  if (cur.question?.seq !== seq) return;
  setLive(botId, { question: null, awaiting: null, activity: cur.isRunning ? cur.activity : null });
}

/**
 * Live state is in memory, so a restart forgets that a bot is waiting on a question. Rebuild it from the
 * transcript: a question card still pending, with no later message from the person (a typed reply counts as
 * an answer). Call once at boot.
 */
export function restorePendingQuestions() {
  const rows = db
    .prepare(
      `SELECT r.bot_id, r.seq, r.body, r.created_at FROM rows r
       JOIN bots b ON b.id = r.bot_id AND b.generation = r.generation
       WHERE r.kind = 'card'
         AND json_valid(r.body)
         AND json_extract(r.body, '$.card') = 'question'
         AND json_extract(r.body, '$.status') = 'pending'
         AND NOT EXISTS (
           SELECT 1 FROM rows m
           WHERE m.bot_id = r.bot_id AND m.generation = r.generation AND m.seq > r.seq
             AND m.kind = 'message' AND json_valid(m.body) AND json_extract(m.body, '$.role') = 'user')
       ORDER BY r.seq ASC`,
    )
    .all() as any[];
  const latest = new Map<string, any>();
  for (const r of rows) latest.set(r.bot_id, r); // the newest pending question per bot wins
  for (const r of latest.values()) {
    const body = JSON.parse(r.body);
    live.set(r.bot_id, {
      ...getLive(r.bot_id),
      botId: r.bot_id,
      isRunning: false,
      activity: { kind: 'waiting_for_you', since: r.created_at },
      awaiting: { reason: body.question, since: r.created_at },
      question: { seq: r.seq, question: body.question, options: Array.isArray(body.options) ? body.options : [] },
    });
  }
  return latest.size;
}

export const allLive = (userId: string) => listBots(userId).map((b) => getLive(b.id));

// ---------- routines / tasks ----------

export function describeCron(expr: string): string {
  const p = expr.trim().split(/\s+/);
  if (p.length !== 5) return expr;
  const [m, h, dom, mon, dow] = p;
  const time = /^\d+$/.test(m) && /^\d+$/.test(h) ? new Date(2000, 0, 1, +h, +m).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : null;
  if (time && dom === '*' && mon === '*' && dow === '*') return `Every day at ${time}`;
  if (time && dom === '*' && mon === '*' && dow === '1-5') return `Weekdays at ${time}`;
  if (time && dom === '*' && mon === '*' && /^[0-6]$/.test(dow)) return `Every ${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][+dow]} at ${time}`;
  if (m === '0' && h === '*') return 'Every hour';
  if (/^\*\/\d+$/.test(m) && h === '*' && dom === '*' && mon === '*' && dow === '*') return `Every ${m.slice(2)} minutes`;
  if (m === '0' && /^\*\/\d+$/.test(h) && dom === '*' && mon === '*' && dow === '*') return `Every ${h.slice(2)} hours`;
  return expr;
}

function describeEventSlug(schedule: string) {
  const words = schedule.slice(6).split('_');
  const app = words.shift() ?? '';
  return `When ${app.charAt(0) + app.slice(1).toLowerCase()}: ${words.join(' ').toLowerCase()}`;
}

/** What a backup routine includes (stored as JSON in its prompt); anything unreadable means everything. */
export function backupParts(prompt: unknown): BackupParts {
  let v: any = {};
  try { v = JSON.parse(String(prompt ?? '{}')); } catch { /* everything */ }
  return { memory: v?.memory !== false, skills: v?.skills !== false, trace: v?.trace !== false };
}

/** Failed runs in a row after which a routine pauses itself, once they also span ROUTINE_FAILING_MS. */
export const MAX_ROUTINE_FAILURES = 5;
/** So a short outage, or a burst of events during one, does not switch off a routine that runs often. */
export const ROUTINE_FAILING_MS = 6 * 3600_000;

/** How late a run may start before it counts as missed. */
const LATE_MS = 2 * 60_000;
/** The first time a routine was due since its latest run (or since it was switched on) without starting. */
export function overdueSince(r: any, at = Date.now()): number | null {
  if (!r.enabled || r.schedule.startsWith('event:')) return null;
  // A timer can fire a moment early; without the second, that same time would look due again.
  const from = Math.max((r.last_run_at ?? 0) + 1000, r.due_since ?? r.created_at);
  try {
    const due = new Cron(r.schedule, { timezone: r.timezone, paused: true }).nextRun(new Date(from))?.getTime() ?? null;
    return due != null && due + LATE_MS < at ? due : null;
  } catch { return null; /* invalid cron */ }
}

export function toRoutine(r: any): Routine {
  let nextRunAt: number | null = null;
  try {
    nextRunAt = r.enabled ? new Cron(r.schedule, { timezone: r.timezone, paused: true }).nextRun()?.getTime() ?? null : null;
  } catch { /* invalid cron */ }
  return {
    id: r.id, botId: r.bot_id, name: r.name, prompt: r.prompt, schedule: r.schedule, timezone: r.timezone,
    enabled: !!r.enabled, nextRunAt, lastRunAt: r.last_run_at, description: r.schedule.startsWith('event:') ? describeEventSlug(r.schedule) : describeCron(r.schedule),
    action: r.action === 'github-backup' ? 'github-backup' : null,
    backup: r.action === 'github-backup' ? backupParts(r.prompt) : null,
    overdueSince: overdueSince(r),
    lastStatus: r.last_status ?? null, lastError: r.last_error ?? null, failureCount: r.failure_count,
    pausedByFailures: !r.enabled && r.failure_count >= MAX_ROUTINE_FAILURES && r.failing_since == null,
  };
}

export const listRoutines = (botId: string) => (db.prepare('SELECT * FROM routines WHERE bot_id=? ORDER BY created_at').all(botId) as any[]).map(toRoutine);

export const toTask = (r: any): Task => ({ id: r.id, botId: r.bot_id, title: r.title, state: r.state, note: r.note, updatedAt: r.updated_at });
export const listTasks = (botId: string) => (db.prepare('SELECT * FROM tasks WHERE bot_id=? ORDER BY updated_at DESC').all(botId) as any[]).map(toTask);
