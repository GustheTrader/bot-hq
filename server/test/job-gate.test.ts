import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-test-'));

// A stand-in for Hermes: each turn stays open until the test ends it.
const turns: { input: string; end: (text?: string) => void; gone: boolean }[] = [];
const hermes = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    if (!req.url?.endsWith('/v1/responses')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{}'); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': open\n\n');
    const turn = { input: JSON.parse(raw).input as string, gone: false, end: (text = 'ok') => {
      res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ item: { type: 'message', content: [{ text }] } })}\n\n`);
      res.end('event: response.completed\ndata: {"response":{}}\n\n');
    } };
    res.on('close', () => { turn.gone = true; });
    turns.push(turn);
  });
});
await new Promise<void>((ok) => { hermes.listen(0, '127.0.0.1', ok); });
after(() => { hermes.closeAllConnections(); hermes.close(); });

process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.HERMES_HOME_PRIMARY = path.join(tmp, '.hermes');
process.env.ENGINES_DIR = path.join(tmp, 'engines');
process.env.HERMES_URL = `http://127.0.0.1:${(hermes.address() as AddressInfo).port}`;
process.env.HERMES_BIN = path.join(tmp, 'no-hermes');
fs.mkdirSync(process.env.HERMES_HOME_PRIMARY, { recursive: true });
Object.assign(process.env, { XAI_API_KEY: 'test', COMPOSIO_API_KEY: '', DATA_DIR: tmp, SESSION_SECRET: 'test', COMPUTER_PROVIDER: 'local', ALLOWED_EMAILS: '', GROK_TEST_NO_SCREEN: '1', NODE_ENV: 'test', MAX_BOTS: '8' });

const { db, now } = await import('../src/db.js');
(await import('../src/agent/subagents.js')).initSubagents();
const L = await import('../src/agent/loop.js');
const G = await import('../src/job-gate.js');
const H = await import('../src/gate-hook.js');
const F = await import('../src/gate-hook-files.js');
const { heldDeploy } = await import('../src/routes-gate.js');
const { api, findOrCreateUser } = await import('../src/routes.js');
const { mcpApi } = await import('../src/mcp.js');
const { mcpToken } = await import('../src/engine.js');
const { createSession } = await import('../src/lib/auth.js');
const { getLive } = await import('../src/store.js');
const { Hono } = await import('hono');

const owner = findOrCreateUser('owner@example.com', 'Owner').id;
const outside = findOrCreateUser('out@example.com', 'Out').id;
const newBot = (id: string, user: string, engine: string) => db.prepare('INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,engine,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(id, user, id, '', '', '', 'blob', 'black', 'personal', engine, now(), now());
db.prepare("UPDATE bots SET engine=NULL WHERE engine='primary'").run();
newBot('gus', owner, 'primary');
newBot('visitor', outside, 'managed');

const until = async (what: string, f: () => unknown, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await f()) return; await new Promise((ok) => setTimeout(ok, 20)); }
  assert.fail(`timed out waiting for ${what}`);
};
const say = (text: string) => { L.enqueue('gus', { type: 'user', text }); return G.listGate(owner).open.find((j) => j.title === text)!.id; };
const status = (id: string) => G.gateRow(id)!.status;
const turnFor = async (text: string) => { await until(`the turn "${text}"`, () => turns.some((t) => t.input.includes(text))); return turns.find((t) => t.input.includes(text))!; };
const command = (cmd: string, wait?: number) => H.checkHermesStep('gus', { tool_name: 'terminal', tool_input: { command: cmd } }, wait) as Promise<any>;
const asked = async () => { await until('a question', () => L.openApprovals(owner).length); return L.openApprovals(owner)[0]; };

test('every job is on the page: running, waiting and how it ended', async () => {
  const [a, b] = [say('first job'), say('second job')];
  const turn = await turnFor('first job');
  assert.deepEqual(G.listGate(owner).open.map((j) => [j.title, j.status, j.source]), [['first job', 'running', 'user'], ['second job', 'waiting', 'user']]);
  assert.deepEqual(G.listGate(outside), { open: [], recent: [] });
  turn.end();
  (await turnFor('second job')).end();
  await until('both to end', () => status(a) === 'done' && status(b) === 'done');
  assert.equal(G.listGate(owner).recent[0].id, b);
});

test('a paused job that has not begun steps aside for the next one, survives a restart, and goes on when resumed', async () => {
  const first = say('busy'); const held = say('hold this'); const next = say('goes ahead');
  const busy = await turnFor('busy');
  G.pauseJob(owner, held);
  assert.deepEqual(L.waitingFor('gus').map((w) => w.text), ['goes ahead']);
  busy.end();
  (await turnFor('goes ahead')).end();
  await until('the others to end', () => status(first) === 'done' && status(next) === 'done');
  G.recoverGate();
  assert.deepEqual([status(held), G.listGate(owner).open[0].paused], ['waiting', true]);
  assert.ok(!turns.some((t) => t.input.includes('hold this')));
  G.resumeJob(owner, held);
  (await turnFor('hold this')).end();
  await until('it to end', () => status(held) === 'done');
});

test('stopping: one that waits never runs, one that runs is cut off, and only the owner can', async () => {
  const ends: string[] = [];
  const off = L.onTurnEnd((e) => ends.push(e.outcome));
  const runs = say('cut me'); const waits = say('never mind');
  const turn = await turnFor('cut me');
  await assert.rejects(G.stopGateJob(outside, runs), /no such job/);
  await G.stopGateJob(owner, waits);
  await G.stopGateJob(owner, runs);
  await until('the turn to end', () => status(runs) === 'stopped');
  await until('Hermes to be told', () => turn.gone);
  assert.deepEqual([status(waits), ends], ['stopped', ['removed', 'stopped']]);
  assert.ok(!turns.some((t) => t.input.includes('never mind')));
  assert.throws(() => G.pauseJob(owner, runs), /already ended/);
  off();
});

test('a running job that is paused holds at its next tool call', async () => {
  const id = say('use a tool');
  const turn = await turnFor('use a tool');
  G.pauseJob(owner, id);
  let answered = false;
  const res = Promise.resolve(mcpApi.request('/gus', { method: 'POST', headers: { authorization: `Bearer ${mcpToken('gus')}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_routines', arguments: {} } }) })).then((r) => { answered = true; return r.json() as any; });
  await new Promise((ok) => setTimeout(ok, 900));
  assert.equal(answered, false);
  assert.match((await command('ls', 30)).reason, /paused this job/);
  G.resumeJob(owner, id);
  const said = await res; assert.ok(said.result && !said.result.isError, JSON.stringify(said));
  assert.deepEqual(await command('ls'), {});
  turn.end();
  await until('it to end', () => status(id) === 'done');
});

test('a risky command waits for a yes; the answer counts once; “always” is for that job', async () => {
  const id = say('ship it');
  const turn = await turnFor('ship it');
  const first = command('git push --force');
  const q = await asked();
  assert.deepEqual([q.jobId, q.tool], [id, 'gate:command']);
  assert.match(q.detail, /git push --force/);
  assert.ok(getLive('gus').awaiting, 'the bot shows as waiting for the owner');
  L.resolveApproval(owner, q.id, 'allow');
  assert.deepEqual(await first, {});
  const second = command('git push --force');
  L.resolveApproval(owner, (await asked()).id, 'deny');
  assert.match((await second).reason, /did not allow/);
  assert.match((await command('git push --force')).reason, /did not allow/, 'a no holds for this job');
  const third = command('pkill node');
  L.resolveApproval(owner, (await asked()).id, 'always');
  assert.deepEqual(await third, {});
  assert.deepEqual(await command('git push --mirror x'), {}, 'the rest of the job is allowed');
  assert.match((await command('rm -rf /')).reason, /never allows/);
  turn.end();
  await until('it to end', () => status(id) === 'done');
  const later = say('another day');
  const t2 = await turnFor('another day');
  const again = command('pkill node');
  L.resolveApproval(owner, (await asked()).id, 'deny');
  assert.match((await again).reason, /did not allow/);
  t2.end();
  await until('it to end', () => status(later) === 'done');
});

test('a yes that comes after the command gave up is kept, and the bot is told', async () => {
  H.startGateHook(L.enqueue);
  const id = say('slow owner');
  const turn = await turnFor('slow owner');
  assert.match((await command('git push -f', 30)).reason, /not answered yet/);
  turn.end();
  await until('the turn to end', () => status(id) === 'done');
  L.enqueue('gus', { type: 'user', text: 'unrelated chat' });
  (await turnFor('unrelated chat')).end();
  L.expireStaleApprovals();
  assert.equal(L.openApprovals(owner).length, 1, 'still open after a new message and a restart');
  L.resolveApproval(owner, L.openApprovals(owner)[0].id, 'allow');
  const told = await turnFor('has now allowed the step');
  assert.deepEqual(await command('git push -f'), {});
  const once = command('git push -f', 30);
  assert.match((await once).reason, /not answered yet/, 'one yes, one run');
  L.resolveApproval(owner, L.openApprovals(owner)[0].id, 'deny');
  told.end();
  await until('all to end', () => !G.listGate(owner).open.length);
});

test('after a restart, turns that died with it are closed', () => {
  const id = G.openJob({ userId: owner, botId: 'gus', kind: 'turn', source: 'routine', title: 'x', status: 'running' });
  G.recoverGate();
  assert.deepEqual([status(id), G.gateRow(id)!.reason], ['stopped', 'Bot HQ restarted']);
});

test('the hook’s endpoint needs the bot’s own token; bots of other accounts are the sandbox’s business', async () => {
  const post = (bot: string, token: string) => mcpApi.request(`/${bot}/gate`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ tool_name: 'terminal', tool_input: { command: 'rm -rf /' } }) });
  assert.equal((await post('gus', mcpToken('visitor'))).status, 401);
  assert.equal(((await (await post('gus', mcpToken('gus'))).json()) as any).decision, 'block');
  assert.deepEqual(await (await post('visitor', mcpToken('visitor'))).json(), {});
  assert.deepEqual(H.stepsOf('patch', { patch: '*** Begin Patch\n*** Update File: a.ts\n*** Add File: /root/.ssh/authorized_keys\n' }).map((s) => s.path), ['a.ts', '/root/.ssh/authorized_keys']);
});

test('a workspace member cannot allow a command on the owner’s computer', async () => {
  const member = findOrCreateUser('member@example.com', 'Member').id;
  db.prepare('INSERT INTO workspace_members(user_id,workspace_id,added_at) VALUES (?,?,?)').run(member, owner, now());
  const app = new Hono();
  app.get('/:id', (c) => { createSession(c, c.req.param('id')); return c.text('ok'); });
  const waiting = command('pkill x', 5000);
  const q = await asked();
  const answer = async (who: string) => api.request(`/approvals/${q.id}`, { method: 'POST', headers: { cookie: (await app.request(`/${who}`)).headers.get('set-cookie')!.split(';')[0], 'content-type': 'application/json' }, body: '{"decision":"allow"}' });
  assert.equal((await answer(member)).status, 403);
  assert.equal((await answer(owner)).status, 200);
  assert.deepEqual(await waiting, {});
});

test('the hook is added beside other hooks, once, and taken out again', () => {
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'shell-hooks-allowlist.json'), JSON.stringify({ approvals: [{ event: 'post_tool_call', command: 'mine' }] }));
  const other = { matcher: 'x', command: 'mine' };
  const cfg: any = { model: 'm', hooks: { pre_tool_call: [other], post_tool_call: [other] } };
  assert.equal(F.setHook(cfg, home, true), true);
  assert.equal(F.setHook(cfg, home, true), false, 'no change, no rewrite');
  assert.deepEqual(cfg.hooks.pre_tool_call.map((h: any) => h.command), ['mine', F.hookCommand(home)]);
  for (let i = 0; i < 2; i++) F.writeHookFiles(home, 'http://127.0.0.1:9/mcp/gus/gate', 'tok');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'shell-hooks-allowlist.json'), 'utf8')).approvals.map((a: any) => a.command), ['mine', F.hookCommand(home)]);
  assert.equal(F.setHook(cfg, home, false), true);
  assert.deepEqual(cfg, { model: 'm', hooks: { pre_tool_call: [other], post_tool_call: [other] } });
  assert.equal(F.hookPossible('/a b', { PATH: '/usr/bin' }), false);
  assert.equal(F.hookPossible('/a', { PATH: '/usr/bin', BH_GATE_HOOK: '0' }), false);
});

test('the hook script: passes the answer on, lets go when Bot HQ has no gate, and refuses when it does not answer', { skip: process.platform === 'win32' && 'needs /bin/sh and curl' }, async () => {
  let reply: [number, string] = [200, '{}'];
  let got = '';
  const hq = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { got = `${req.headers.authorization} ${b}`; res.writeHead(reply[0]); res.end(reply[1]); }); });
  await new Promise<void>((ok) => { hq.listen(0, '127.0.0.1', ok); });
  const url = `http://127.0.0.1:${(hq.address() as AddressInfo).port}/mcp/gus/gate`;
  const home = path.join(tmp, 'script');
  fs.mkdirSync(home);
  F.writeHookFiles(home, url, 'tok');
  const { execFile } = await import('node:child_process');
  const run = () => new Promise<string>((ok, bad) => { const c = execFile('/bin/sh', [path.join(home, 'bothq-gate.sh')], (e, out) => (e ? bad(e) : ok(out.trim()))); c.stdin!.end('{"tool_name":"terminal"}'); });
  assert.equal(await run(), '{}');
  assert.equal(got, 'Bearer tok {"tool_name":"terminal"}');
  reply = [200, '{"decision":"block","reason":"no"}'];
  assert.equal(await run(), reply[1]);
  reply = [404, '<html>'];
  assert.equal(await run(), '');
  reply = [401, 'x'];
  assert.equal(JSON.parse(await run()).decision, 'block');
  hq.closeAllConnections(); hq.close();
  fs.writeFileSync(path.join(home, 'bothq-gate.sh.conf'), fs.readFileSync(path.join(home, 'bothq-gate.sh.conf'), 'utf8').replace(/^retry.*\n/gm, ''));
  assert.equal(JSON.parse(await run()).decision, 'block');
  if (process.platform === 'linux') assert.equal(execFileSync('stat', ['-c', '%a', path.join(home, 'bothq-gate.sh.conf')], { encoding: 'utf8' }).trim(), '600', 'it holds the bot’s token');
});

test('a deploy held for memory is shown', () => {
  const dir = path.join(tmp, 'deploy-state');
  fs.mkdirSync(dir);
  assert.equal(heldDeploy(dir), null);
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ result: 'held', detail: 'abc is waiting', at: 't' }));
  assert.deepEqual(heldDeploy(dir), { detail: 'abc is waiting', at: 't' });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ result: 'deployed', detail: 'abc' }));
  assert.equal(heldDeploy(dir), null);
});
