import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { getProject, ProjectError } from './projects.js';
import type { BoardCard, BoardStage } from './types.js';

/**
 * The project board: a kanban of cards (Backlog → To do → In progress → Review → Done) that people and
 * bots share. A card can belong to a project and be assigned to one bot.
 *
 * The rule that makes it a review gate: only a person moves a card into Done (or out of it). A bot can
 * pick up its own cards and hand them over to Review with a note on what it did and how to check it.
 */

export const STAGES: readonly BoardStage[] = ['backlog', 'todo', 'doing', 'review', 'done'];
/** The stages a bot may move its own card to. Done is the person's call. */
export const BOT_STAGES: readonly BoardStage[] = ['todo', 'doing', 'review'];

export const BOARD_LIMITS = { cards: 1000, title: 160, note: 4000, reason: 600 } as const;

db.exec(`
CREATE TABLE IF NOT EXISTS board_cards (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT 'backlog',
  position REAL NOT NULL DEFAULT 0,
  -- 'user', or 'bot:<id>' when a bot added it.
  created_by TEXT NOT NULL DEFAULT 'user',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS board_cards_user ON board_cards(user_id, stage, position);
-- Every column change, kept even after the card is deleted (with its title then), for performance reviews.
CREATE TABLE IF NOT EXISTS board_moves (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_id TEXT NOT NULL,
  title TEXT NOT NULL,
  -- The bot the card was assigned to at the time (null = unassigned).
  bot_id TEXT,
  from_stage TEXT,
  to_stage TEXT NOT NULL,
  -- 'user', or 'bot:<id>'.
  actor TEXT NOT NULL,
  -- Why a person sent it back (optional).
  reason TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS board_moves_bot ON board_moves(user_id, bot_id, at);
CREATE INDEX IF NOT EXISTS board_moves_card ON board_moves(card_id, at);
`);

/** Who is changing a card: the signed-in person, or one of their bots (through its tools). */
export type Actor = { kind: 'user' } | { kind: 'bot'; botId: string };

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const clean = (s: unknown, max: number) => (typeof s === 'string' ? s.replace(CONTROL, '').trim().slice(0, max) : '');
const oneLine = (s: unknown, max: number) => clean(s, max * 2).replace(/\s*[\r\n]+\s*/g, ' ').slice(0, max).trim();
const isStage = (s: unknown): s is BoardStage => typeof s === 'string' && (STAGES as readonly string[]).includes(s);

const toCard = (r: any): BoardCard => ({
  id: r.id, projectId: r.project_id ?? null, botId: r.bot_id ?? null, title: r.title, note: r.note, stage: r.stage,
  position: r.position, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
});

const row = (userId: string, id: string) => db.prepare('SELECT * FROM board_cards WHERE id=? AND user_id=?').get(id, userId) as any;

const changed = (userId: string) => hub.emit(userId, { type: 'board' });

const actorId = (a: Actor) => (a.kind === 'bot' ? `bot:${a.botId}` : 'user');
function logMove(userId: string, card: { id: string; title: string; bot_id: string | null }, from: BoardStage | null, to: BoardStage, actor: Actor, reason = '', at = now()) {
  db.prepare('INSERT INTO board_moves(user_id,card_id,title,bot_id,from_stage,to_stage,actor,reason,at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(userId, card.id, card.title, card.bot_id, from, to, actorId(actor), reason, at);
}

/** One of the person's own bots that can do work (a team channel can't: work goes to a single bot). */
function ownBot(userId: string, botId: unknown): string | null {
  if (botId === null || botId === undefined || botId === '') return null;
  if (typeof botId !== 'string') throw new ProjectError('Pick one of your bots.', 404);
  const b = db.prepare("SELECT id, COALESCE(kind,'agent') kind FROM bots WHERE id=? AND user_id=?").get(botId, userId) as any;
  if (!b || b.kind === 'team') throw new ProjectError('Pick one of your bots.', 404);
  return b.id;
}

function ownProject(userId: string, projectId: unknown): string | null {
  if (projectId === null || projectId === undefined || projectId === '') return null;
  if (typeof projectId !== 'string' || !getProject(userId, projectId)) throw new ProjectError('Project not found.', 404);
  return projectId;
}

/** Puts a card at the bottom of its column. */
const endOf = (userId: string, stage: BoardStage) =>
  ((db.prepare('SELECT MAX(position) p FROM board_cards WHERE user_id=? AND stage=?').get(userId, stage) as any)?.p ?? 0) + 1;

export function listCards(userId: string, filter: { projectId?: string | null; botId?: string } = {}): BoardCard[] {
  const where = ['user_id=?'];
  const args: unknown[] = [userId];
  // projectId: undefined = every card; null = cards with no project; a string = that project's cards.
  if (filter.projectId === null) where.push('project_id IS NULL');
  else if (filter.projectId !== undefined) { where.push('project_id=?'); args.push(filter.projectId); }
  if (filter.botId) { where.push('bot_id=?'); args.push(filter.botId); }
  const order = STAGES.map((s, i) => `WHEN '${s}' THEN ${i}`).join(' ');
  return (db.prepare(`SELECT * FROM board_cards WHERE ${where.join(' AND ')} ORDER BY CASE stage ${order} ELSE 9 END, position, created_at`).all(...args) as any[]).map(toCard);
}

export function getCard(userId: string, id: string): BoardCard | null {
  const r = row(userId, id);
  return r ? toCard(r) : null;
}

/** `reason`: why a person sent the card back (kept in its history for the bot's review; never stored on the card). */
export interface CardInput { title?: unknown; note?: unknown; stage?: unknown; projectId?: unknown; botId?: unknown; position?: unknown; reason?: unknown }

export function createCard(userId: string, input: CardInput, actor: Actor = { kind: 'user' }): BoardCard {
  const title = oneLine(input.title, BOARD_LIMITS.title);
  if (!title) throw new ProjectError('A card needs a title.');
  const count = (db.prepare('SELECT COUNT(*) n FROM board_cards WHERE user_id=?').get(userId) as any).n;
  if (count >= BOARD_LIMITS.cards) throw new ProjectError(`The board is full (${BOARD_LIMITS.cards} cards). Delete some done cards first.`, 409);
  const stage: BoardStage = input.stage === undefined ? 'backlog' : isStage(input.stage) ? input.stage : (() => { throw new ProjectError('Unknown column.'); })();
  // A bot proposes work; it never adds a card that is already approved.
  if (actor.kind === 'bot' && stage === 'done') throw new ProjectError('Only a person moves a card to Done.', 409);
  const projectId = ownProject(userId, input.projectId);
  const botId = ownBot(userId, input.botId);
  const id = newId('card');
  const t = now();
  // The card and its first history row are written together, or neither is.
  db.transaction(() => {
    db.prepare('INSERT INTO board_cards(id,user_id,project_id,bot_id,title,note,stage,position,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, userId, projectId, botId, title, clean(input.note, BOARD_LIMITS.note), stage, endOf(userId, stage), actorId(actor), t, t);
    logMove(userId, { id, title, bot_id: botId }, null, stage, actor, '', t);
  })();
  changed(userId);
  return getCard(userId, id)!;
}

export function updateCard(userId: string, id: string, input: CardInput, actor: Actor = { kind: 'user' }): BoardCard {
  const r = row(userId, id);
  if (!r) throw new ProjectError('Card not found.', 404);
  if (actor.kind === 'bot') {
    // A bot only works its own cards, and only moves them and adds a note.
    if (r.bot_id !== actor.botId) throw new ProjectError('That card is not assigned to you.', 409);
    if (input.title !== undefined || input.projectId !== undefined || input.botId !== undefined) throw new ProjectError('A bot can only move its card and add a note.', 409);
    if (r.stage === 'done') throw new ProjectError('That card is done; only a person reopens it.', 409);
    if (input.stage !== undefined && !(BOT_STAGES as readonly unknown[]).includes(input.stage)) throw new ProjectError('Move it to todo, doing or review. Only a person moves a card to Done.', 409);
  }
  const next = { title: r.title as string, note: r.note as string, stage: r.stage as BoardStage, project_id: r.project_id as string | null, bot_id: r.bot_id as string | null, position: r.position as number };
  if (input.title !== undefined) {
    next.title = oneLine(input.title, BOARD_LIMITS.title);
    if (!next.title) throw new ProjectError('A card needs a title.');
  }
  if (input.note !== undefined) next.note = clean(input.note, BOARD_LIMITS.note);
  if (input.projectId !== undefined) next.project_id = ownProject(userId, input.projectId);
  if (input.botId !== undefined) next.bot_id = ownBot(userId, input.botId);
  if (input.stage !== undefined) {
    if (!isStage(input.stage)) throw new ProjectError('Unknown column.');
    if (input.stage !== next.stage) { next.stage = input.stage; next.position = endOf(userId, input.stage); }
  }
  if (input.position !== undefined) {
    if (typeof input.position !== 'number' || !Number.isFinite(input.position)) throw new ProjectError('Bad position.');
    next.position = input.position;
  }
  db.transaction(() => {
    db.prepare('UPDATE board_cards SET title=?, note=?, stage=?, project_id=?, bot_id=?, position=?, updated_at=? WHERE id=? AND user_id=?')
      .run(next.title, next.note, next.stage, next.project_id, next.bot_id, next.position, now(), id, userId);
    if (next.stage !== r.stage) {
      // A reason only counts when a person sends a card back out of Review.
      const sentBack = actor.kind === 'user' && r.stage === 'review' && next.stage !== 'done';
      // Leaving In progress or Review settles the work done so far: it belongs to the bot that had the card, even
      // if the same change reassigns it. Any other move (starting work, say) goes to the new assignee.
      const credited = r.stage === 'doing' || r.stage === 'review' ? r.bot_id : next.bot_id;
      logMove(userId, { id, title: next.title, bot_id: credited }, r.stage, next.stage, actor, sentBack ? clean(input.reason, BOARD_LIMITS.reason) : '');
    }
  })();
  changed(userId);
  return getCard(userId, id)!;
}

export function deleteCard(userId: string, id: string): boolean {
  const ok = db.prepare('DELETE FROM board_cards WHERE id=? AND user_id=?').run(id, userId).changes > 0;
  if (ok) changed(userId);
  return ok;
}

/** What the bot is told when a person starts a card: the card itself and how to hand it back. */
export function cardBrief(card: BoardCard): string {
  return [
    `Board card ${card.id}: ${card.title}`,
    card.note ? `\n${card.note}` : '',
    `\nThis card is now In progress and assigned to you. When the work is finished, call board_move with card_id "${card.id}", stage "review" and a note saying what you did and how the person can check it (a link, a file, a diff or test results). If you get stuck or need something from the person, move it to "todo" with a note saying what you need. Only the person moves it to Done.`,
  ].join('');
}

/** What the chat shows for a started card: the card itself, without the hand-back instructions the bot gets. */
export function cardShown(card: BoardCard): string {
  return `Board card: ${card.title}${card.note ? `\n\n${card.note}` : ''}`;
}
