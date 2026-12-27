import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';

process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.DB_PATH = (await import('node:path')).join((await import('node:os')).tmpdir(), `la-agents-test-${process.pid}.db`);

// A stand-in for the CRM, with an invented person.
const seen: { path: string; method: string; headers: http.IncomingHttpHeaders }[] = [];
let answer: { status: number; body: object } = { status: 200, body: { agentId: 'b-scout', brief: 'Prepare a call to Jordan Example.' } };
let claim: { status: number; body: object } = { status: 200, body: {} };
const upstream = http.createServer((req, res) => {
  seen.push({ path: req.url ?? '', method: req.method ?? '', headers: req.headers });
  const a = req.url?.endsWith('/brief') ? answer : claim;
  req.resume(); res.writeHead(a.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(a.body));
});
await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
after(() => upstream.close());
process.env.LOSTASSETS_URL = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
process.env.LOSTASSETS_KEY = 'the-app-key';

const { db, now } = await import('../src/db.js');
const { createSession } = await import('../src/lib/auth.js');
const { lostassetsAgents, lostassetsHandOff, setStartForTests } = await import('../src/lostassets-agents.js');
const { startWork } = await import('../src/routes-launch.js');
const { initSubagents } = await import('../src/agent/subagents.js');
initSubagents(); // adds bots.hidden, as the server does at boot
const app = new Hono();
app.get('/agents', lostassetsAgents);
app.post('/assignments/:id/hand-off', lostassetsHandOff);

const cookieFor = async (id: string) => {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.com`, id, now());
  const s = new Hono();
  s.get('/', (c) => { createSession(c, id); return c.text('ok'); });
  return (await s.request('/')).headers.get('set-cookie')!.split(';')[0];
};
const owner = await cookieFor('u-owner'), other = await cookieFor('u-other');
db.pragma('foreign_keys = OFF');
const bot = (id: string, user: string, name: string, more = '') => { db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, user, name, now(), now()); if (more) db.prepare(`UPDATE bots SET ${more} WHERE id=?`).run(id); };
bot('b-main', 'u-owner', 'Main', "engine='primary'"); bot('b-scout', 'u-owner', 'Scout'); bot('b-team', 'u-owner', 'A team', "kind='team'"); bot('b-gone', 'u-owner', 'Gone', 'hidden=1'); bot('b-other', 'u-other', 'Not yours');

const given: { bot: string; text: string }[] = [], shown: { bot: string; text: string }[] = [];
setStartForTests((user, input) => startWork(user, input, { getBotRow: (id) => db.prepare('SELECT * FROM bots WHERE id=?').get(id) as any, appendRow: (b, _kind, body) => { shown.push({ bot: b, text: body.text }); }, enqueue: (b, t) => { given.push({ bot: b, text: t.text }); } }));
const hand = (cookie?: string, id = 'task_1', type = 'application/json') => app.request(`/assignments/${id}/hand-off`, { method: 'POST', body: '{}', headers: { 'content-type': type, ...(cookie ? { cookie } : {}) } });

test('only people who may open Lost Assets see the agents, and only their own', async () => {
  for (const cookie of [undefined, other]) assert.equal((await app.request('/agents', { headers: cookie ? { cookie } : {} })).status, 403);
  const r = await app.request('/agents', { headers: { cookie: owner } });
  assert.deepEqual(((await r.json()) as any).agents, [{ id: 'b-main', name: 'Main' }, { id: 'b-scout', name: 'Scout' }]);
});

test('nobody else can hand anything over, nor can another site', async () => {
  for (const cookie of [undefined, other]) assert.equal((await hand(cookie)).status, 403);
  assert.equal((await hand(owner, 'task_1', 'text/plain')).status, 415);
  assert.equal((await hand(owner, 'lead_1')).status, 404);
  assert.deepEqual([seen.length, given.length], [0, 0]);
});

test('the brief goes to the agent, and the CRM hears that it did', async () => {
  assert.deepEqual(await (await hand(owner)).json(), { ok: true });
  assert.equal(given.length, 1);
  assert.equal(given[0].bot, 'b-scout');
  assert.match(given[0].text, /Prepare a call to Jordan Example/);
  assert.deepEqual(shown, [{ bot: 'b-scout', text: 'Prepare a call to Jordan Example.' }], 'it shows in that chat');
  assert.deepEqual(seen.map((s) => `${s.method} ${s.path}`), ['GET /api/crm/assignments/task_1/brief', 'POST /api/crm/assignments/task_1/handed']);
  for (const s of seen) assert.deepEqual([s.headers['x-lostassets-key'], s.headers['x-lostassets-user'], s.headers.cookie], ['the-app-key', 'u-owner', undefined], s.path);
});

test('a refusal is passed on; a hidden agent, a team or somebody else’s agent gets nothing', async () => {
  const before = [given.length, seen.filter((s) => s.path.endsWith('/handed')).length];
  answer = { status: 400, body: { error: 'Scout has this brief already.' } };
  const r = await hand(owner);
  assert.deepEqual([r.status, ((await r.json()) as any).error], [400, 'Scout has this brief already.']);
  for (const agentId of ['b-other', 'b-gone', 'b-team', undefined]) {
    answer = { status: 200, body: { agentId, brief: 'Hello' } };
    assert.equal((await hand(owner)).status, 409, String(agentId));
  }
  assert.deepEqual([given.length, seen.filter((s) => s.path.endsWith('/handed')).length], before);
});

test('unless the CRM marks it as given, the agent gets nothing, so a retry can’t give it twice', async () => {
  const before = [given.length, shown.length];
  answer = { status: 200, body: { agentId: 'b-scout', brief: 'Hello' } };
  claim = { status: 400, body: { error: 'Scout has this brief already.' } };
  assert.equal((await hand(owner)).status, 400);
  claim = { status: 500, body: {} };
  assert.equal((await hand(owner)).status, 502);
  claim = { status: 200, body: {} };
  answer = { status: 200, body: { agentId: 'b-scout', brief: ' \n ' } };
  const marks = seen.filter((s) => s.path.endsWith('/handed')).length;
  assert.equal((await hand(owner)).status, 502, 'an empty brief');
  assert.equal(seen.filter((s) => s.path.endsWith('/handed')).length, marks, 'is not marked as given');
  assert.deepEqual([given.length, shown.length], before);
});
