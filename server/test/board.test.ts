import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.SESSION_SECRET = 'test-secret';
process.env.ORGO_API_KEY = 'test';

const { db, now } = await import('../src/db.js');
const { newId } = await import('../src/lib/ids.js');
const { hub } = await import('../src/lib/hub.js');
const B = await import('../src/board.js');
const P = await import('../src/projects.js');
const { toolMap } = await import('../src/agent/tools.js');

function mkUser(): string {
  const id = newId('usr');
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.com`, id, now());
  return id;
}
function mkBot(userId: string, name: string, kind: 'agent' | 'team' = 'agent'): string {
  const id = newId('bot');
  db.prepare("INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,kind,created_at,updated_at) VALUES (?,?,?,'','','','circle','blue','personal',?,?,?)")
    .run(id, userId, name, kind, now(), now());
  return id;
}

test('cards go to the bottom of their column and list in board order', () => {
  const u = mkUser();
  const a = B.createCard(u, { title: 'First' });
  const b = B.createCard(u, { title: 'Second' });
  const c = B.createCard(u, { title: 'Reviewing', stage: 'review' });
  assert.equal(a.stage, 'backlog');
  assert.ok(b.position > a.position);
  B.updateCard(u, a.id, { stage: 'doing' });
  assert.deepEqual(B.listCards(u).map((x) => [x.title, x.stage]), [['Second', 'backlog'], ['First', 'doing'], ['Reviewing', 'review']]);
  assert.equal(c.createdBy, 'user');
});

test('titles are required and cleaned; unknown columns, projects and bots are refused', () => {
  const u = mkUser();
  const other = mkUser();
  assert.throws(() => B.createCard(u, { title: '   ' }), /needs a title/);
  assert.equal(B.createCard(u, { title: 'Line\none\u0007' }).title, 'Line one');
  assert.throws(() => B.createCard(u, { title: 'x', stage: 'shipped' }), /Unknown column/);
  assert.throws(() => B.createCard(u, { title: 'x', projectId: 'prj_nope' }), /Project not found/);
  // Another person's bot, or a team channel, can't be assigned.
  assert.throws(() => B.createCard(u, { title: 'x', botId: mkBot(other, 'Theirs') }), /Pick one of your bots/);
  assert.throws(() => B.createCard(u, { title: 'x', botId: mkBot(u, 'Crew', 'team') }), /Pick one of your bots/);
  // Another person's card is invisible.
  const mine = B.createCard(u, { title: 'Mine' });
  assert.equal(B.getCard(other, mine.id), null);
  assert.throws(() => B.updateCard(other, mine.id, { stage: 'done' }), /not found/);
  assert.equal(B.deleteCard(other, mine.id), false);
});

test('the review gate: a bot moves only its own cards, never to or from Done, and never edits the rest', () => {
  const u = mkUser();
  const bot = mkBot(u, 'Builder');
  const peer = mkBot(u, 'Peer');
  const card = B.createCard(u, { title: 'Build patio page', botId: bot });
  const asBot = { kind: 'bot', botId: bot } as const;
  assert.equal(B.updateCard(u, card.id, { stage: 'doing' }, asBot).stage, 'doing');
  assert.equal(B.updateCard(u, card.id, { stage: 'review', note: 'Done: see PR 12' }, asBot).note, 'Done: see PR 12');
  assert.throws(() => B.updateCard(u, card.id, { stage: 'done' }, asBot), /Only a person/);
  assert.throws(() => B.updateCard(u, card.id, { stage: 'review' }, { kind: 'bot', botId: peer }), /not assigned to you/);
  assert.throws(() => B.updateCard(u, card.id, { title: 'Renamed' }, asBot), /only move its card/);
  assert.throws(() => B.updateCard(u, card.id, { botId: peer }, asBot), /only move its card/);
  assert.throws(() => B.createCard(u, { title: 'Pre-approved', stage: 'done' }, asBot), /Only a person/);
  // The person approves it; after that the bot can't reopen it.
  assert.equal(B.updateCard(u, card.id, { stage: 'done' }).stage, 'done');
  assert.throws(() => B.updateCard(u, card.id, { stage: 'todo' }, asBot), /only a person reopens/);
});

test('project filter, and a deleted project or bot takes its cards or assignment with it', () => {
  const u = mkUser();
  const p = P.createProject(u, { name: 'Website' });
  const bot = mkBot(u, 'Writer');
  const inP = B.createCard(u, { title: 'Hero copy', projectId: p.id, botId: bot });
  B.createCard(u, { title: 'Loose' });
  assert.deepEqual(B.listCards(u, { projectId: p.id }).map((c) => c.title), ['Hero copy']);
  assert.deepEqual(B.listCards(u, { projectId: null }).map((c) => c.title), ['Loose']);
  assert.deepEqual(B.listCards(u, { botId: bot }).map((c) => c.id), [inP.id]);
  db.prepare('DELETE FROM bots WHERE id=?').run(bot);
  assert.equal(B.getCard(u, inP.id)!.botId, null, 'unassigned, not deleted');
  P.deleteProject(u, p.id);
  assert.equal(B.getCard(u, inP.id), null, 'cards go with their project');
});

test('every change tells the person\'s open apps to refresh the board', () => {
  const u = mkUser();
  const seen: unknown[] = [];
  const orig = hub.emit.bind(hub);
  (hub as any).emit = (userId: string, ev: unknown) => { if (userId === u) seen.push(ev); return orig(userId, ev as any); };
  try {
    const c = B.createCard(u, { title: 'x' });
    B.updateCard(u, c.id, { note: 'y' });
    B.deleteCard(u, c.id);
  } finally { (hub as any).emit = orig; }
  assert.deepEqual(seen, [{ type: 'board' }, { type: 'board' }, { type: 'board' }]);
});

test('the brief tells the bot how to hand the card back', () => {
  const u = mkUser();
  const card = B.createCard(u, { title: 'Fix login', note: 'Users get 500 on submit' });
  const brief = B.cardBrief(card);
  assert.match(brief, new RegExp(`Board card ${card.id}: Fix login`));
  assert.match(brief, /Users get 500 on submit/);
  assert.match(brief, /board_move with card_id/);
  assert.match(brief, /Only the person moves it to Done/);
  assert.equal(B.cardShown(card), 'Board card: Fix login\n\nUsers get 500 on submit', 'the chat shows the card, not the instructions');
});

test('bot tools: list own cards, add to the backlog by project name, move to review but not done', async () => {
  const u = mkUser();
  const bot = mkBot(u, 'Builder');
  P.createProject(u, { name: 'Patio Site' });
  const ctx = { userId: u, botId: bot, depth: 0 } as any;
  const added = JSON.parse((await toolMap.get('board_add')!.impl({ title: 'Draft gallery', project: 'patio site', assign_to_me: true }, ctx)).output);
  assert.equal(added.stage, 'backlog');
  assert.match((await toolMap.get('board_add')!.impl({ title: 'x', project: 'Nope' }, ctx)).output, /No project "Nope"\. Projects: Patio Site \(prj_/);
  const listed = (await toolMap.get('board_list')!.impl({}, ctx)).output;
  assert.match(listed, /\[backlog\] Draft gallery \(card_id card_.*project Patio Site, assigned to you\)/);
  assert.match((await toolMap.get('board_move')!.impl({ card_id: added.card_id, stage: 'review', note: 'See /gallery' }, ctx)).output, /Moved to review/);
  assert.match((await toolMap.get('board_move')!.impl({ card_id: added.card_id, stage: 'done' }, ctx)).output, /^Error: .*Only a person/);
  assert.equal(B.getCard(u, added.card_id)!.stage, 'review');
});

test('a project name two projects share is refused; the id still works', async () => {
  const u = mkUser();
  const bot = mkBot(u, 'Builder');
  const a = P.createProject(u, { name: 'Site' });
  P.createProject(u, { name: 'site' });
  const ctx = { userId: u, botId: bot, depth: 0 } as any;
  assert.match((await toolMap.get('board_add')!.impl({ title: 'x', project: 'Site' }, ctx)).output, /^Error: Several projects are named "Site"\. Use the id instead: prj_/);
  const ok = JSON.parse((await toolMap.get('board_add')!.impl({ title: 'x', project: a.id }, ctx)).output);
  assert.equal(B.getCard(u, ok.card_id)!.projectId, a.id);
});

test('Start only starts cards that have not started: not In progress, Review or Done', async () => {
  const { boardApi } = await import('../src/routes-board.js');
  const { Hono } = await import('hono');
  const u = mkUser();
  const bot = mkBot(u, 'Builder');
  // Stand in for the auth middleware: requireUser reads the session cookie, so mount the routes behind a fake user.
  const app = new Hono();
  app.use('*', async (c: any, next) => { c.set('user', { id: u }); await next(); });
  const sub = new Hono();
  (boardApi as any).routes.filter((r: any) => r.method !== 'ALL').forEach((r: any) => (sub as any).on(r.method, r.path, r.handler));
  app.route('/b', sub);
  for (const stage of ['doing', 'review', 'done'] as const) {
    const c = B.createCard(u, { title: stage, botId: bot, stage });
    const r = await app.request(`/b/${c.id}/start`, { method: 'POST' });
    assert.equal(r.status, 409, stage);
    assert.equal(B.getCard(u, c.id)!.stage, stage, 'left where it was');
  }
  const none = B.createCard(u, { title: 'unassigned' });
  assert.equal((await app.request(`/b/${none.id}/start`, { method: 'POST' })).status, 400);
});
