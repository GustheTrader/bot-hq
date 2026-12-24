import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import { freeChat } from './free-llm.js';

/**
 * What a bot learns from being corrected (the active-learning half of Agent Employee Training).
 *
 * When a person sends a card back out of Review with a reason, the reason is a correction: it says what the
 * bot got wrong and what to do instead. Each reason becomes a lesson stored against the bot, and the lessons
 * that are still on are put into the bot's instructions on every turn ("Corrections you have been given"), so
 * the next attempt follows them. Nothing is inferred from a bare send-back; a lesson only exists when the
 * person typed a reason.
 *
 * `distill` folds the last few weeks of reasons into a handful of short standing rules, so a dozen similar
 * corrections read as one instruction. Distilled rules land switched off: a person turns one on from
 * Performance reviews, so a bad summary never silently changes how a bot behaves.
 */

db.exec(`CREATE TABLE IF NOT EXISTS bot_lessons (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  -- 'sendback' when it came from a review reason, 'distilled' when the model folded several reasons together,
  -- 'manual' when a person typed it on the Performance page.
  source TEXT NOT NULL DEFAULT 'sendback',
  card_id TEXT,
  times_seen INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bot_lessons_bot ON bot_lessons(bot_id, active, updated_at);`);

/** The most lessons one bot carries; each one costs a line in every turn's instructions. */
export const MAX_LESSONS = 40;
export const MAX_LESSON_TEXT = 400;
/** Only the newest few go into the prompt, so an old correction cannot crowd out the current instructions. */
export const PROMPT_LESSONS = 12;

const clean = (s: unknown, max: number) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, max) : '');
/** Two reasons that differ only in case or spacing are the same correction. */
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

export interface Lesson {
  id: string; botId: string; text: string; source: string; cardId: string | null;
  timesSeen: number; active: boolean; createdAt: number; updatedAt: number;
}

const toLesson = (r: any): Lesson => ({
  id: r.id, botId: r.bot_id, text: r.text, source: r.source, cardId: r.card_id ?? null,
  timesSeen: r.times_seen, active: !!r.active, createdAt: r.created_at, updatedAt: r.updated_at,
});

/**
 * Keep a correction for a bot. A reason too short to be a correction ("no", "fix it") is dropped: it would
 * only teach the bot noise. A repeat of a known lesson bumps its count instead of adding a row.
 */
export function recordLesson(userId: string, botId: string, rawText: unknown, source: 'sendback' | 'distilled' | 'manual' = 'sendback', cardId: string | null = null): Lesson | null {
  const text = clean(rawText, MAX_LESSON_TEXT);
  if (text.length < 15) return null;
  const bot = db.prepare('SELECT id FROM bots WHERE id=? AND user_id=?').get(botId, userId) as any;
  if (!bot) return null;
  const rows = db.prepare('SELECT * FROM bot_lessons WHERE bot_id=? ORDER BY created_at DESC').all(botId) as any[];
  const k = key(text);
  const same = rows.find((r) => key(r.text) === k);
  if (same) {
    db.prepare('UPDATE bot_lessons SET times_seen=times_seen+1, updated_at=? WHERE id=?').run(now(), same.id);
    return toLesson(db.prepare('SELECT * FROM bot_lessons WHERE id=?').get(same.id));
  }
  if (rows.length >= MAX_LESSONS) {
    // Make room by dropping the oldest lesson nobody has repeated.
    const oldest = [...rows].reverse().find((r) => r.times_seen <= 1);
    if (oldest) db.prepare('DELETE FROM bot_lessons WHERE id=?').run(oldest.id);
    else return null;
  }
  const id = newId('lsn');
  const t = now();
  db.prepare('INSERT INTO bot_lessons(id,user_id,bot_id,text,source,card_id,times_seen,active,created_at,updated_at) VALUES (?,?,?,?,?,?,1,1,?,?)')
    .run(id, userId, botId, text, source, cardId, t, t);
  return toLesson(db.prepare('SELECT * FROM bot_lessons WHERE id=?').get(id));
}

/** Every lesson for a bot, newest first; ?active=on for only the ones in force. */
export function listLessons(userId: string, botId: string, onlyActive = false): Lesson[] {
  const bot = db.prepare('SELECT id FROM bots WHERE id=? AND user_id=?').get(botId, userId) as any;
  if (!bot) return [];
  const sql = `SELECT * FROM bot_lessons WHERE bot_id=?${onlyActive ? ' AND active=1' : ''} ORDER BY updated_at DESC`;
  return (db.prepare(sql).all(botId) as any[]).map(toLesson);
}

export function setLessonActive(userId: string, lessonId: string, active: boolean): Lesson | null {
  const r = db.prepare('SELECT * FROM bot_lessons WHERE id=? AND user_id=?').get(lessonId, userId) as any;
  if (!r) return null;
  db.prepare('UPDATE bot_lessons SET active=?, updated_at=? WHERE id=?').run(active ? 1 : 0, now(), lessonId);
  return toLesson(db.prepare('SELECT * FROM bot_lessons WHERE id=?').get(lessonId));
}

export function deleteLesson(userId: string, lessonId: string): boolean {
  return db.prepare('DELETE FROM bot_lessons WHERE id=? AND user_id=?').run(lessonId, userId).changes > 0;
}

/** The corrections section of a bot's instructions; empty when it has none in force. */
export function lessonsPrompt(botId: string): string {
  const rows = (db.prepare(`SELECT text FROM bot_lessons WHERE bot_id=? AND active=1 ORDER BY updated_at DESC LIMIT ${PROMPT_LESSONS}`).all(botId) as { text: string }[]);
  if (!rows.length) return '';
  return `\n## Corrections you have been given\nThese come from work a person sent back. Follow them; they take precedence over your own habits.\n${rows.map((r) => `- ${r.text}`).join('\n')}\n`;
}

/**
 * Fold the bot's recent send-back reasons into short standing rules (switched off until a person turns one
 * on). Returns the rules it stored. A bot with fewer than three reasons learns nothing: there is nothing to
 * generalize from yet.
 */
export async function distillLessons(userId: string, botId: string, days = 30): Promise<Lesson[]> {
  const bot = db.prepare('SELECT id, name, label FROM bots WHERE id=? AND user_id=?').get(botId, userId) as any;
  if (!bot) return [];
  const since = now() - days * 86_400_000;
  const reasons = (db.prepare(`SELECT reason, title FROM board_moves WHERE user_id=? AND bot_id=? AND reason<>'' AND at>? ORDER BY at DESC LIMIT 60`)
    .all(userId, botId, since) as { reason: string; title: string }[]);
  if (reasons.length < 3) return [];
  const known = listLessons(userId, botId).map((l) => key(l.text));
  const list = reasons.map((r, i) => `${i + 1}. [${r.title}] ${r.reason}`).join('\n');
  const out = await freeChat([
    { role: 'system', content: 'You turn review comments into short standing rules for an AI worker. Reply with at most 3 rules, one per line, each a single imperative sentence under 160 characters, no numbering, no preamble. Only generalize what the comments actually say; do not invent policies.' },
    { role: 'user', content: `Comments a reviewer left when sending work back to "${bot.name}":\n${list}` },
  ], { maxTokens: 300 });
  const rules = out.split('\n').map((s) => s.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').trim())
    .filter((s) => s.length >= 15 && s.length <= 200 && !known.includes(key(s)))
    .slice(0, 3);
  const stored: Lesson[] = [];
  for (const rule of rules) {
    const l = recordLesson(userId, botId, rule, 'distilled');
    if (l) {
      // A distilled rule has to be accepted by a person before it changes what the bot does.
      db.prepare('UPDATE bot_lessons SET active=0 WHERE id=?').run(l.id);
      stored.push({ ...l, active: false });
    }
  }
  return stored;
}
