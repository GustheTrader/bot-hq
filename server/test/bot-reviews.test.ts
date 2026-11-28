import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-reviews-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.SESSION_SECRET = 'test-secret';
process.env.ORGO_API_KEY = 'test';

const { db, now } = await import('../src/db.js');
const { newId } = await import('../src/lib/ids.js');
const B = await import('../src/board.js');
const R = await import('../src/bot-reviews.js');
const { toolMap } = await import('../src/agent/tools.js');

const H = 3_600_000;
function mkUser(): string {
  const id = newId('usr');
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.com`, id, now());
  return id;
}
function mkBot(userId: string, name: string): string {
  const id = newId('bot');
  db.prepare("INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,kind,created_at,updated_at) VALUES (?,?,?,'','','','circle','blue','personal','agent',?,?)")
    .run(id, userId, name, now(), now());
  return id;
}
/** Rewrites the times of a card's history, oldest move first, so durations are exact. */
function retime(cardId: string, times: number[]) {
  const ids = (db.prepare('SELECT id FROM board_moves WHERE card_id=? ORDER BY at, id').all(cardId) as { id: number }[]).map((r) => r.id);
  assert.equal(ids.length, times.length, 'one time per move');
  ids.forEach((id, i) => db.prepare('UPDATE board_moves SET at=? WHERE id=?').run(times[i], id));
}

test('every column change is recorded with who moved it; a send-back keeps its reason, other moves never do', () => {
  const u = mkUser();
  const bot = mkBot(u, 'Builder');
  const c = B.createCard(u, { title: 'Gallery', botId: bot });
  B.updateCard(u, c.id, { stage: 'doing' }, { kind: 'bot', botId: bot });
  B.updateCard(u, c.id, { stage: 'review', reason: 'ignored' }, { kind: 'bot', botId: bot });
  B.updateCard(u, c.id, { stage: 'todo', reason: '  Photos are too big\u0007 ' });
  B.updateCard(u, c.id, { note: 'only a note' }); // not a move
  const moves = db.prepare('SELECT from_stage, to_stage, actor, reason, bot_id FROM board_moves WHERE card_id=? ORDER BY id').all(c.id) as any[];
  assert.deepEqual(moves.map((m) => [m.from_stage, m.to_stage, m.actor, m.reason]), [
    [null, 'backlog', 'user', ''],
    ['backlog', 'doing', `bot:${bot}`, ''],
    ['doing', 'review', `bot:${bot}`, ''],
    ['review', 'todo', 'user', 'Photos are too big'],
  ]);
  assert.ok(moves.every((m) => m.bot_id === bot));
  // The history outlives the card.
  B.deleteCard(u, c.id);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM board_moves WHERE card_id=?').get(c.id) as any).n, 4);
});

test('a review counts work, first-time approvals, waits and cycle times, and shows the send-back reasons', () => {
  const u = mkUser();
  const bot = mkBot(u, 'Builder');
  const idle = mkBot(u, 'Idle');
  const asBot = { kind: 'bot', botId: bot } as const;
  const t0 = now() - 10 * 24 * H;

  // Card A: started, handed in, approved first time. Review wait 2 h, start to approval 6 h.
  const a = B.createCard(u, { title: 'A', botId: bot });
  B.updateCard(u, a.id, { stage: 'doing' }, asBot);
  B.updateCard(u, a.id, { stage: 'review' }, asBot);
  B.updateCard(u, a.id, { stage: 'done' });
  retime(a.id, [t0, t0 + H, t0 + 5 * H, t0 + 7 * H]);

  // Card B: sent back once (with a reason), then approved. Waits 1 h and 3 h; start to approval 10 h.
  const b = B.createCard(u, { title: 'B', botId: bot });
  B.updateCard(u, b.id, { stage: 'doing' }, asBot);
  B.updateCard(u, b.id, { stage: 'review' }, asBot);
  B.updateCard(u, b.id, { stage: 'todo', reason: 'Missing mobile layout' });
  B.updateCard(u, b.id, { stage: 'doing' }, asBot);
  B.updateCard(u, b.id, { stage: 'review' }, asBot);
  B.updateCard(u, b.id, { stage: 'done' });
  retime(b.id, [t0, t0 + H, t0 + 2 * H, t0 + 3 * H, t0 + 4 * H, t0 + 8 * H, t0 + 11 * H]);

  // Card C: approved first time (wait 1 h, start to approval 2 h).
  const c = B.createCard(u, { title: 'C', botId: bot });
  B.updateCard(u, c.id, { stage: 'doing' }, asBot);
  B.updateCard(u, c.id, { stage: 'review' }, asBot);
  B.updateCard(u, c.id, { stage: 'done' });
  retime(c.id, [t0, t0 + H, t0 + 2 * H, t0 + 3 * H]);

  // Card D: in progress and untouched for 4 days (stuck).
  const d = B.createCard(u, { title: 'D', botId: bot, stage: 'doing' });
  db.prepare('UPDATE board_cards SET updated_at=? WHERE id=?').run(now() - 4 * 24 * H, d.id);

  const { bots } = R.listReviews(u, 30);
  assert.equal(bots[0].name, 'Builder', 'most reviewed work first');
  const r = bots[0];
  assert.equal(r.started, 4, 'A, B, C, and D (made straight into In progress)');
  assert.equal(r.handedIn, 4);
  assert.equal(r.approved, 3);
  assert.equal(r.sentBack, 1);
  assert.equal(Math.round(r.firstPassRate! * 100), 67, 'A and C first time, B not');
  assert.equal(r.avgReviewWaitMs, Math.round((2 + 1 + 3 + 1) * H / 4));
  assert.equal(r.avgCycleMs, Math.round((6 + 10 + 2) * H / 3));
  assert.equal(r.open, 1);
  assert.equal(r.stuck, 1);
  assert.deepEqual(r.feedback.map((f) => [f.title, f.reason]), [['B', 'Missing mobile layout']]);
  assert.equal(r.verdict, 'steady');
  assert.match(r.summary, /67% approved the first time/);

  const quiet = bots.find((x) => x.name === 'Idle')!;
  assert.equal(quiet.botId, idle);
  assert.equal(quiet.verdict, 'new');
  assert.equal(quiet.summary, 'No reviewed work yet.');
  assert.equal(quiet.firstPassRate, null);
  assert.equal(quiet.avgCycleMs, null);

  // Outside the period: a 7-day review leaves the 10-day-old work out but still counts what is open now.
  const week = R.listReviews(u, 7).bots.find((x) => x.name === 'Builder')!;
  assert.equal(week.approved, 0);
  assert.equal(week.open, 1);
});

test('verdicts need enough decisions: strong, steady, coaching', () => {
  const u = mkUser();
  const mk = (name: string, plan: ('ok' | 'back')[][]) => {
    const bot = mkBot(u, name);
    for (const steps of plan) {
      const c = B.createCard(u, { title: name, botId: bot });
      B.updateCard(u, c.id, { stage: 'doing' }, { kind: 'bot', botId: bot });
      for (const s of steps) {
        B.updateCard(u, c.id, { stage: 'review' }, { kind: 'bot', botId: bot });
        B.updateCard(u, c.id, { stage: s === 'ok' ? 'done' : 'todo' });
      }
    }
  };
  mk('Two', [['ok'], ['ok']]);
  mk('Strong', [['ok'], ['ok'], ['ok'], ['ok'], ['ok']]);
  mk('Coach', [['back', 'ok'], ['back', 'ok'], ['ok']]);
  const by = new Map(R.listReviews(u).bots.map((b) => [b.name, b]));
  assert.equal(by.get('Two')!.verdict, 'new');
  assert.match(by.get('Two')!.summary, /Too little reviewed work to judge \(2 decisions\)/);
  assert.equal(by.get('Strong')!.verdict, 'strong');
  assert.equal(by.get('Coach')!.verdict, 'coaching');
  assert.match(by.get('Coach')!.summary, /Only 33%/);
});

test('the bot sees why its card came back, until it moves the card on; my_review reads its own review', async () => {
  const u = mkUser();
  const bot = mkBot(u, 'Writer');
  const ctx = { userId: u, botId: bot, depth: 0 } as any;
  const c = B.createCard(u, { title: 'Hero copy', botId: bot });
  B.updateCard(u, c.id, { stage: 'review' }, { kind: 'bot', botId: bot });
  B.updateCard(u, c.id, { stage: 'todo', reason: 'Too long; keep it under 12 words' });
  assert.match((await toolMap.get('board_list')!.impl({}, ctx)).output, /Sent back by the person: Too long; keep it under 12 words/);
  const review = (await toolMap.get('my_review')!.impl({}, ctx)).output;
  assert.match(review, /Your review for the last 30 days/);
  assert.match(review, /Why work was sent back[\s\S]*Hero copy: Too long; keep it under 12 words/);
  B.updateCard(u, c.id, { stage: 'doing' }, { kind: 'bot', botId: bot });
  assert.doesNotMatch((await toolMap.get('board_list')!.impl({}, ctx)).output, /Sent back by the person/);
});

test('the period is clamped to 1-365 days', () => {
  const u = mkUser();
  assert.equal(R.listReviews(u, 0).days, 1);
  assert.equal(R.listReviews(u, 9999).days, 365);
  assert.equal(R.listReviews(u, Number.NaN).days, 30);
});

test('reassignment: work is credited to the bot that did it, and one bot is not judged on another bot\'s send-backs', () => {
  const u = mkUser();
  const a = mkBot(u, 'A');
  const b = mkBot(u, 'B');
  const t0 = now() - 2 * 24 * H;
  // A starts and hands in; the person sends it back and gives it to B, who starts, hands in and is approved.
  const c = B.createCard(u, { title: 'Pricing', botId: a });
  B.updateCard(u, c.id, { stage: 'doing' }, { kind: 'bot', botId: a });
  B.updateCard(u, c.id, { stage: 'review' }, { kind: 'bot', botId: a });
  B.updateCard(u, c.id, { stage: 'todo', reason: 'Wrong prices' });
  B.updateCard(u, c.id, { botId: b });
  B.updateCard(u, c.id, { stage: 'doing' }, { kind: 'bot', botId: b });
  B.updateCard(u, c.id, { stage: 'review' }, { kind: 'bot', botId: b });
  B.updateCard(u, c.id, { stage: 'done' });
  retime(c.id, [t0, t0 + H, t0 + 2 * H, t0 + 3 * H, t0 + 4 * H, t0 + 6 * H, t0 + 7 * H]);
  const by = new Map(R.listReviews(u).bots.map((x) => [x.name, x]));
  assert.equal(by.get('A')!.sentBack, 1);
  assert.equal(by.get('A')!.approved, 0);
  assert.equal(by.get('B')!.approved, 1);
  assert.equal(by.get('B')!.firstPassRate, 1, "A's send-back doesn't count against B");
  assert.equal(by.get('B')!.avgCycleMs, 3 * H, "from B's own start, not A's");

  // Reassigning and approving in one change: the approval is A's work.
  const d = B.createCard(u, { title: 'Logo', botId: a });
  B.updateCard(u, d.id, { stage: 'review' }, { kind: 'bot', botId: a });
  B.updateCard(u, d.id, { botId: b, stage: 'done' });
  const last = db.prepare('SELECT bot_id, to_stage FROM board_moves WHERE card_id=? ORDER BY id DESC LIMIT 1').get(d.id) as any;
  assert.deepEqual([last.bot_id, last.to_stage], [a, 'done']);
  // Reassigning and starting in one change: the start is the new bot's.
  const e = B.createCard(u, { title: 'Icons', botId: a });
  B.updateCard(u, e.id, { botId: b, stage: 'doing' });
  assert.equal((db.prepare('SELECT bot_id FROM board_moves WHERE card_id=? ORDER BY id DESC LIMIT 1').get(e.id) as any).bot_id, b);
});

test('a card in progress for exactly 3 days counts as stuck; my_review only computes the asking bot', async () => {
  const u = mkUser();
  const bot = mkBot(u, 'Slow');
  const at = now();
  const c = B.createCard(u, { title: 'x', botId: bot, stage: 'doing' });
  db.prepare('UPDATE board_cards SET updated_at=? WHERE id=?').run(at - R.STUCK_AFTER_MS, c.id);
  assert.equal(R.listReviews(u, 30, at).bots[0].stuck, 1);
  const other = mkBot(u, 'Other');
  assert.deepEqual(R.listReviews(u, 30, at, other).bots.map((b) => b.name), ['Other']);
});

test('GET /api/board/reviews: signed out is refused; the default period is 30 days and ?days is clamped', async () => {
  const { boardApi } = await import('../src/routes-board.js');
  const { Hono } = await import('hono');
  assert.equal((await boardApi.request('/reviews')).status, 401, 'needs a signed-in person');
  const u = mkUser();
  mkBot(u, 'Builder');
  // Mount the board routes behind a stand-in for the sign-in check.
  const app = new Hono();
  app.use('*', async (c: any, next) => { c.set('user', { id: u }); await next(); });
  const sub = new Hono();
  (boardApi as any).routes.filter((r: any) => r.method !== 'ALL').forEach((r: any) => (sub as any).on(r.method, r.path, r.handler));
  app.route('/b', sub);
  const def = await (await app.request('/b/reviews')).json() as any;
  assert.equal(def.days, 30);
  assert.deepEqual(def.bots.map((b: any) => [b.name, b.verdict]), [['Builder', 'new']]);
  assert.equal((await (await app.request('/b/reviews?days=7')).json() as any).days, 7);
  assert.equal((await (await app.request('/b/reviews?days=5000')).json() as any).days, 365);
  assert.equal((await (await app.request('/b/reviews?days=abc')).json() as any).days, 30);
});
