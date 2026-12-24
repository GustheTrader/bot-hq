import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// /api/pillars over HTTP: who may read, who may write, and which answers a bad body or another workspace's id get.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pillars-routes-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.PROVIDER_KEYS_FILE = path.join(dir, 'provider-keys.json');
process.env.SESSION_SECRET = 'test-secret';
process.env.ALLOWED_EMAILS = '';
process.env.OLLAMA_API_KEY = 'test-ollama-key';
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.OLLAMA_CLOUD_URL = 'http://127.0.0.1:9/v1';
process.env.FREE_FALLBACK = 'none';
delete process.env.USD_PER_MTOK_IN;
delete process.env.USD_PER_MTOK_OUT;

const { db, now } = await import('../src/db.js');
const { newId } = await import('../src/lib/ids.js');
const { createSession } = await import('../src/lib/auth.js');
const A = await import('../src/access.js');
const B = await import('../src/board.js');
const S = await import('../src/spaces.js');
const { pillarsApi } = await import('../src/routes-pillars.js');
const { Hono } = await import('hono');

after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* still open */ } });

function mkUser(name: string): string {
  const id = newId('usr');
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.com`, name, now());
  return id;
}
function mkBot(userId: string, name: string): string {
  const id = newId('bot');
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, name, now(), now());
  return id;
}

const owner = mkUser('Owner');
const editor = mkUser('Editor');
const viewer = mkUser('Viewer');
const stranger = mkUser('Stranger');
const ownerBot = mkBot(owner, 'Helper');
const foreignBot = mkBot(stranger, 'Foreigner');
const space = S.createSpace(owner, { name: 'Alpha' });
const foreignSpace = S.createSpace(stranger, { name: 'Beta' });
const card = B.createCard(owner, { title: 'Ship the parser' });

// Members are inserted after the pillars routes load, since access.ts is what adds the role column.
for (const id of [editor, viewer]) {
  db.prepare('INSERT INTO workspace_members(user_id, workspace_id, added_at) VALUES (?,?,?)').run(id, owner, now());
}
A.setRole(owner, viewer, 'viewer');

const signIn = new Hono();
signIn.get('/:id', (c) => { createSession(c, c.req.param('id')); return c.text('ok'); });
const cookies = new Map<string, string>();
async function cookieFor(id: string): Promise<string> {
  let c = cookies.get(id);
  if (!c) { c = (await signIn.request(`/${id}`)).headers.get('set-cookie')!.split(';')[0]; cookies.set(id, c); }
  return c;
}
type Body = Record<string, unknown> | string | undefined;
async function as(who: string | null, p: string, method = 'GET', body?: Body) {
  const headers: Record<string, string> = {};
  if (who) headers.cookie = await cookieFor(who);
  if (body !== undefined) headers['content-type'] = 'application/json';
  return pillarsApi.request(p, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
}
const json = async (r: Response) => (await r.json()) as any;

test('nobody signed in is turned away on every pillars route', async () => {
  for (const [p, method] of [['/access', 'GET'], ['/evals', 'GET'], ['/evals', 'POST'], ['/privacy', 'GET'], ['/access/usage', 'GET'], ['/board/cards/x/evidence', 'GET']] as const) {
    assert.equal((await as(null, p, method)).status, 401, `${method} ${p}`);
  }
});

test('every member reads their own role, the member list and the budget', async () => {
  const o = await as(owner, '/access');
  assert.equal(o.status, 200);
  const ob = await json(o);
  assert.equal(ob.role, 'owner');
  assert.equal(ob.limit.monthlyUsd, 0, 'a new workspace has no limit');
  assert.equal(ob.budget.over, false);
  assert.deepEqual(new Map(ob.members.map((m: any) => [m.id, m.role])).get(viewer), 'viewer');
  assert.deepEqual(new Map(ob.members.map((m: any) => [m.id, m.role])).get(editor), 'editor');

  assert.equal((await json(await as(editor, '/access'))).role, 'editor');
  assert.equal((await json(await as(viewer, '/access'))).role, 'viewer');
  assert.equal((await json(await as(stranger, '/access'))).role, 'owner', 'a stranger is the owner of their own workspace');
  assert.equal((await json(await as(viewer, '/access'))).members.some((m: any) => m.id === stranger), false, 'nobody else\'s members leak in');

  const usage = await as(viewer, '/access/usage?days=7');
  assert.equal(usage.status, 200);
  const ub = await json(usage);
  assert.equal(ub.days, 7);
  assert.equal(ub.daily.length, 7);
});

test('editors write, viewers read with the reason attached', async () => {
  const refused = await as(viewer, '/evals', 'POST', { botId: ownerBot, name: 'Tone' });
  assert.equal(refused.status, 403);
  assert.match((await json(refused)).error, /read-only member cannot create an eval set/);

  const made = await as(editor, '/evals', 'POST', { botId: ownerBot, name: 'Tone checks' });
  assert.equal(made.status, 201);
  const set = (await json(made)).set;

  assert.deepEqual((await json(await as(viewer, '/evals'))).sets.map((s: any) => s.name), ['Tone checks']);

  assert.equal((await as(viewer, `/evals/${set.id}`, 'DELETE')).status, 403);
  assert.equal((await as(viewer, `/evals/${set.id}`, 'PATCH', { note: 'x' })).status, 403);
  assert.equal((await as(editor, `/evals/${set.id}`, 'PATCH', { note: ' nightly ' })).status, 200);

  assert.equal((await as(viewer, `/board/cards/${card.id}/evidence`, 'POST', { body: 'proof' })).status, 403);
  const ev = await as(editor, `/board/cards/${card.id}/evidence`, 'POST', { body: 'all tests pass' });
  assert.equal(ev.status, 201);
  const evidence = (await json(ev)).evidence;
  assert.equal((await json(await as(viewer, `/board/cards/${card.id}/evidence`))).evidence.length, 1);
  assert.equal((await as(viewer, `/board/evidence/${evidence.id}`, 'DELETE')).status, 403);
  assert.equal((await as(editor, `/board/evidence/${evidence.id}`, 'DELETE')).status, 200);
});

test('money, roles and what gets kept are the owner\'s alone', async () => {
  const denied = 'Only the workspace owner can change this.';
  for (const [who, p, method, body] of [
    [editor, '/privacy', 'PUT', { traceMode: 'off' }],
    [viewer, '/privacy', 'PUT', { traceMode: 'off' }],
    [editor, '/access/limit', 'PUT', { monthlyUsd: 5 }],
    [editor, `/members/${viewer}/role`, 'PUT', { role: 'editor' }],
    [editor, `/members/${viewer}/cap`, 'PUT', { monthlyUsd: 3 }],
    [editor, '/privacy/erase', 'POST', { confirm: 'erase' }],
  ] as const) {
    const r = await as(who as string, p, method, body as Body);
    assert.equal(r.status, 403, `${who} ${method} ${p}`);
    assert.equal((await json(r)).error, denied);
  }
  assert.equal((await as(editor, '/privacy/export')).status, 403);
  assert.equal((await as(viewer, '/privacy/export')).status, 403);

  const set = await as(owner, '/privacy', 'PUT', { traceMode: 'redacted', retentionDays: 30 });
  assert.equal(set.status, 200);
  const kept = (await json(set)).privacy;
  assert.deepEqual([kept.traceMode, kept.retentionDays], ['redacted', 30]);

  const exported = await as(owner, '/privacy/export');
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-disposition')!, /bot-hq-trace-\d{4}-\d{2}-\d{2}\.json/);
  assert.equal((await json(exported)).workspaceId, owner);

  const limit = await as(owner, '/access/limit', 'PUT', { monthlyUsd: 25, alertAt: 0.5 });
  assert.equal(limit.status, 200);
  const lb = await json(limit);
  assert.deepEqual(lb.limit, { monthlyUsd: 25, alertAt: 0.5 });
  assert.equal(lb.budget.limit, 25);

  assert.equal((await as(owner, `/members/${viewer}/cap`, 'PUT', { monthlyUsd: 5 })).status, 200);
  assert.equal((await json(await as(owner, '/access'))).members.find((m: any) => m.id === viewer).capUsd, 5);

  const promoted = await as(owner, `/members/${viewer}/role`, 'PUT', { role: 'editor' });
  assert.equal(promoted.status, 200);
  assert.equal((await json(await as(owner, '/access'))).members.find((m: any) => m.id === viewer).role, 'editor');
  // A promoted viewer now writes.
  assert.equal((await as(viewer, '/evals', 'POST', { botId: ownerBot, name: 'From the new editor' })).status, 201);
});

test('a bad body is a 400 with the reason, not a 500', async () => {
  const broken = await as(owner, '/evals', 'POST', '{not json');
  assert.equal(broken.status, 400);
  assert.match((await json(broken)).error, /not valid JSON/);

  const badRole = await as(owner, `/members/${editor}/role`, 'PUT', { role: 'boss' });
  assert.equal(badRole.status, 403, 'a role setter refuses a name it does not know');
  assert.match((await json(badRole)).error, /either editor or viewer/);

  const badLimit = await as(owner, '/access/limit', 'PUT', { monthlyUsd: 1_000_000 });
  assert.equal(badLimit.status, 403, 'an implausible limit is an AccessError');
  assert.match((await json(badLimit)).error, /implausibly large/);

  const badMode = await as(owner, '/privacy', 'PUT', { traceMode: 'everything' });
  assert.equal(badMode.status, 400);
  assert.match((await json(badMode)).error, /full, redacted or off/);

  const badDays = await as(owner, '/privacy', 'PUT', { retentionDays: 4000 });
  assert.equal(badDays.status, 400);
  assert.match((await json(badDays)).error, /0 \(keep forever\) to 3650 days/);

  const noConfirm = await as(owner, '/privacy/erase', 'POST', {});
  assert.equal(noConfirm.status, 400);
  assert.match((await json(noConfirm)).error, /confirm='erase'/);

  const badScope = await as(owner, '/skills/nope/anything/versions');
  assert.equal(badScope.status, 400);
  assert.match((await json(badScope)).error, /scope is bot or project/);

  const emptyRun = await as(owner, `/evals/${(await json(await as(owner, '/evals'))).sets[0].id}/run`, 'POST');
  assert.equal(emptyRun.status, 400);
  assert.match((await json(emptyRun)).error, /at least one case/);
});

test('workspace boundaries: apps and secrets validate, and another workspace is a 404', async () => {
  assert.equal((await as(owner, `/spaces/${space.id}/apps`, 'PUT', { slug: 'Gmail!' })).status, 400);
  assert.match((await json(await as(owner, `/spaces/${space.id}/apps`, 'PUT', { slug: 'Gmail!' }))).error, /Unknown app/);

  const added = await as(owner, `/spaces/${space.id}/apps`, 'PUT', { slug: ' Gmail ' });
  assert.equal(added.status, 200);
  assert.deepEqual((await json(added)).apps, ['gmail']);

  const noValue = await as(owner, `/spaces/${space.id}/secrets`, 'POST', { name: 'STRIPE_KEY' });
  assert.equal(noValue.status, 400);
  assert.match((await json(noValue)).error, /needs a value/);

  const stored = await as(owner, `/spaces/${space.id}/secrets`, 'POST', { name: 'STRIPE_KEY', value: 'sk_test_123' });
  assert.equal(stored.status, 201);
  const secret = (await json(stored)).secret;
  assert.equal(JSON.stringify(secret).includes('sk_test_123'), false, 'the value never comes back');
  assert.deepEqual((await json(await as(owner, `/spaces/${space.id}/secrets`))).secrets.map((s: any) => s.name), ['STRIPE_KEY']);
  assert.equal((await as(owner, `/spaces/${space.id}/secrets/${secret.id}`, 'DELETE')).status, 200);
  const again = await as(owner, `/spaces/${space.id}/secrets/${secret.id}`, 'DELETE');
  assert.equal(again.status, 404);
  assert.match((await json(again)).error, /Secret not found/);

  const foreign = await as(owner, `/spaces/${foreignSpace.id}/apps`, 'PUT', { slug: 'gmail' });
  assert.equal(foreign.status, 404);
  assert.match((await json(foreign)).error, /Workspace not found/);
  assert.equal((await as(owner, `/spaces/${foreignSpace.id}/secrets`, 'POST', { name: 'K', value: 'v' })).status, 404);

  // An eval set in another workspace is invisible and unchangeable.
  const theirs = (await json(await as(stranger, '/evals', 'POST', { botId: foreignBot, name: 'Theirs' }))).set;
  const poked = await as(owner, `/evals/${theirs.id}`, 'GET');
  assert.equal(poked.status, 404);
  assert.match((await json(poked)).error, /Eval set not found/);
  assert.equal((await as(owner, `/evals/${theirs.id}`, 'DELETE')).status, 404);
  assert.equal((await as(owner, '/evals')).status, 200);
  assert.equal((await json(await as(owner, '/evals'))).sets.some((s: any) => s.id === theirs.id), false);

  const missing = await as(owner, '/lessons/nope', 'DELETE');
  assert.equal(missing.status, 404);
  assert.match((await json(missing)).error, /Correction not found/);
});
