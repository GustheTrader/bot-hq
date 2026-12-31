import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-durable-test-'));

// ---------- a stand-in for the open model: answers from a script, and records what it was asked ----------

type Reply = { text: string } | { bash: string } | 'hang';
let reply: (body: any) => Reply = () => ({ text: 'ok' });
let waiting = 0; // calls the model has not answered and the worker has not given up
const asked: { url: string; auth: string; body: any }[] = [];
const model = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    const body = JSON.parse(raw || '{}');
    asked.push({ url: req.url ?? '', auth: req.headers.authorization ?? '', body });
    const r = reply(body);
    if (r === 'hang') { waiting++; res.once('close', () => { waiting--; }); return; }
    const delta = 'text' in r ? { content: r.text } : { tool_calls: [{ index: 0, id: `call_${asked.length}`, type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: r.bash }) } }] };
    const chunk = (d: object, finish: string | null) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: d, finish_reason: finish }] })}\n\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`${chunk({ role: 'assistant', ...delta }, null)}${chunk({}, 'text' in r ? 'stop' : 'tool_calls')}data: [DONE]\n\n`);
  });
});
await new Promise<void>((ok) => { model.listen(0, '127.0.0.1', ok); });
const toolResults = (body: any) => (body.messages as any[]).filter((m) => m.role === 'tool');

process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.HERMES_HOME_PRIMARY = path.join(tmp, '.hermes');
process.env.ENGINES_DIR = path.join(tmp, 'engines');
process.env.HERMES_URL = 'http://127.0.0.1:9';
process.env.HERMES_BIN = path.join(tmp, 'no-hermes');
fs.mkdirSync(process.env.HERMES_HOME_PRIMARY, { recursive: true });
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = ''; process.env.DATA_DIR = tmp; process.env.SESSION_SECRET = 'do-not-leak'; process.env.COMPUTER_PROVIDER = 'local';
process.env.ALLOWED_EMAILS = ''; process.env.MAX_BOTS = '20'; process.env.FREE_PROVIDER = 'hq-free'; process.env.FREE_FALLBACK = 'none';
process.env.OLLAMA_API_KEY = 'ollama-do-not-leak';
process.env.MCP_BASE_URL = `http://127.0.0.1:${(model.address() as { port: number }).port}`;

const { db, now } = await import('../src/db.js');
(await import('../src/agent/subagents.js')).initSubagents();
const { hermesPiApi } = await import('../src/routes-pi-durable.js');
const { api, findOrCreateUser } = await import('../src/routes.js');
const P = await import('../src/pi-durable.js');
const { mcpApi } = await import('../src/mcp.js');
const { mcpToken } = await import('../src/engine.js');
const { resolveApproval, openApprovals } = await import('../src/agent/loop.js');
const { gateApi } = await import('../src/routes-gate.js');
const { LIB_ROOT } = await import('../src/harness.js');
const { instructionsFor } = await import('../src/agent/prompt.js');
const { createSession } = await import('../src/lib/auth.js');
const { Hono } = await import('hono');

const owner = findOrCreateUser('owner@example.com', 'Owner').id;
const outside = findOrCreateUser('out@example.com', 'Out').id;
const signIn = new Hono();
signIn.get('/:id', (c) => { createSession(c, c.req.param('id')); return c.text('ok'); });
const call = async (app: { request: typeof api.request }, who: string, url: string, method = 'GET', body?: object) => {
  const cookie = (await signIn.request(`/${who}`)).headers.get('set-cookie')!.split(';')[0];
  return app.request(url, { method, headers: { cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
};
const until = async (what: string, f: () => unknown, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await f()) return; await new Promise((ok) => setTimeout(ok, 50)); }
  assert.fail(`timed out waiting for ${what}`);
};
const told: { botId: string; text: string }[] = [];
const start = () => P.startPiDurable((botId, t) => told.push({ botId, text: (t as { text: string }).text }));
const children: ChildProcess[] = [];
after(async () => {
  for (const c of children) c.kill('SIGKILL');
  await P.closePiDurable();
  model.closeAllConnections(); model.close();
});

let bot = '';

test('only the computer’s owner gets the bot, and only one', async () => {
  assert.equal((await call(hermesPiApi, outside, '/setup', 'POST')).status, 403);
  assert.equal((await (await call(hermesPiApi, outside, '/')).json() as any).allowed, false);
  const [a, b] = await Promise.all([call(hermesPiApi, owner, '/setup', 'POST'), call(hermesPiApi, owner, '/setup', 'POST')]);
  const [x, y] = [await a.json() as any, await b.json() as any];
  assert.equal(x.bot.id, y.bot.id);
  assert.equal(x.bot.piDurable, true);
  bot = x.bot.id;
  const sneaky = await (await call(api, outside, '/bots', 'POST', { name: 'Sneaky', piDurable: true })).json() as any;
  assert.equal(sneaky.bot.piDurable, false, 'not through the ordinary bot route');
});

test('only that bot is briefed and offered the durable tools', async () => {
  const tools = async (id: string) => {
    const r = await mcpApi.request(`/${id}`, { method: 'POST', headers: { authorization: `Bearer ${mcpToken(id)}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    return ((await r.json() as any).result.tools as { name: string }[]).map((t) => t.name).filter((n) => P.DURABLE_TOOLS.has(n)).sort();
  };
  const other = (await (await call(api, owner, '/bots', 'POST', { name: 'Writer' })).json() as any).bot.id;
  assert.deepEqual(await tools(bot), ['durable_start', 'durable_status', 'durable_stop']);
  assert.deepEqual(await tools(other), []);
  assert.match(await instructionsFor(owner, bot), /You are Hermes \+ Pi/);
  assert.doesNotMatch(await instructionsFor(owner, other), /You are Hermes \+ Pi/);
  assert.throws(() => P.startJob(owner, other, 'x', 'do it'), /Only the Hermes \+ Pi bot/);
  assert.throws(() => P.getJob(other, 'dj_nope'), /no such job/);
});

test('a server that does not run schedules starts no job', () => {
  assert.throws(() => P.startJob(owner, bot, 'x', 'do it'), /not running on this server/);
  assert.equal(P.listJobs(bot).length, 0);
});

test('a job killed with its server goes on in the next one, which waits its turn and does not redo the finished step', async () => {
  const run = (mode: string) => {
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./fixtures/pi-durable-server.ts', import.meta.url)), mode, bot], { env: process.env, stdio: ['ignore', 'pipe', 'inherit'] });
    children.push(child);
    const said: any[] = [];
    let buf = '';
    child.stdout!.on('data', (d) => { buf += d; const lines = buf.split('\n'); buf = lines.pop()!; for (const l of lines) if (l.startsWith('@@')) said.push(JSON.parse(l.slice(2))); });
    return { child, said };
  };
  const log = path.join(LIB_ROOT, bot, 'steps.log');
  // Step one appends a line; the model then never answers, so the server dies waiting for it.
  reply = (b) => (toolResults(b).length ? 'hang' : { bash: 'echo one >> steps.log' });
  const first = run('start');
  await until('step one', () => asked.some((a) => toolResults(a.body).length === 1), 120_000);
  const { job } = first.said.find((s) => s.job);
  reply = (b) => (toolResults(b).length === 1 ? { bash: 'echo two >> steps.log' } : toolResults(b).length ? { text: 'Both steps are done.' } : { text: 'STARTED OVER' });
  // The next server is up before the first is gone, as in a deploy.
  const calls = asked.length;
  const second = run('resume');
  await until('the next server', () => second.said.some((s) => s.up), 120_000);
  await new Promise((ok) => setTimeout(ok, 2000));
  assert.equal(asked.length, calls, 'it leaves the job alone while the first server has it');
  first.child.kill('SIGKILL');
  await new Promise((ok) => first.child.once('exit', ok));
  await until('the job to end', () => P.getJob(bot, job).status !== 'running', 60_000);
  assert.deepEqual([P.getJob(bot, job).status, P.getJob(bot, job).answer], ['done', 'Both steps are done.']);
  assert.equal(fs.readFileSync(log, 'utf8').replace(/\r/g, ''), 'one\ntwo\n', 'step one ran once');
  await until('the bot to be told', () => second.said.some((s) => s.told === bot && /Both steps are done/.test(s.text)));
  second.child.kill('SIGKILL');
  await new Promise((ok) => second.child.once('exit', ok));
});

test('a question outlives its server: answered while none runs, the job goes on in the next one', async () => {
  const boot = (mode: string) => {
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./fixtures/pi-durable-server.ts', import.meta.url)), mode, bot], { env: process.env, stdio: ['ignore', 'ignore', 'inherit'] });
    children.push(child);
    return async () => { child.kill('SIGKILL'); await new Promise((ok) => child.once('exit', ok)); };
  };
  reply = (b) => (toolResults(b).length ? { text: 'Asked and done.' } : { bash: 'node -e "console.log(6*7)"' });
  const known = new Set(P.listJobs(bot).map((j) => j.id));
  const kill = boot('start');
  await until('the question', () => openApprovals(owner).length === 1, 120_000);
  await new Promise((ok) => setTimeout(ok, 500));
  await kill();
  const job = P.listJobs(bot).find((j) => !known.has(j.id))!.id;
  resolveApproval(owner, openApprovals(owner)[0].id, 'allow');
  const end = boot('resume');
  await until('the job to end', () => P.getJob(bot, job).status !== 'running', 120_000);
  assert.deepEqual([P.getJob(bot, job).status, P.getJob(bot, job).answer], ['done', 'Asked and done.']);
  assert.match(JSON.stringify(toolResults(asked.at(-1)!.body)), /42/);
  await end();
});

test('the worker reaches the model with the bot’s own token, and its shell sees none of the server’s secrets', async () => {
  start();
  asked.length = 0;
  reply = (b) => (toolResults(b).length ? { text: 'Looked.' } : { bash: 'env' });
  const job = P.startJob(owner, bot, '  Look   around ', 'Print the environment.');
  assert.equal(job.title, 'Look around');
  await until('the job to end', () => P.getJob(bot, job.id).status !== 'running');
  assert.equal(P.getJob(bot, job.id).status, 'done');
  assert.equal(asked[0].url, `/api/free-llm/${bot}/v1/chat/completions`);
  assert.equal(asked[0].auth, `Bearer ${mcpToken(bot)}`);
  const seen = JSON.stringify(toolResults(asked.at(-1)!.body));
  assert.match(seen, /PATH=/i, 'the command did run');
  assert.doesNotMatch(seen, /do-not-leak|SESSION_SECRET|OLLAMA_API_KEY/);
  assert.match(told.at(-1)!.text, /"Look around"[\s\S]*Looked\./);
});

const question = async (job: string) => {
  await until('a question for the owner', () => openApprovals(owner).some((a) => a.jobId === job));
  return openApprovals(owner).find((a) => a.jobId === job)!;
};
const ended = async (job: string) => { await until('the job to end', () => P.getJob(bot, job).status !== 'running'); return P.getJob(bot, job); };
const lastResult = () => JSON.stringify(toolResults(asked.at(-1)!.body).at(-1));

test('the gate: a step beyond plain file work sleeps until the owner answers, and each answer is for that step only', async () => {
  asked.length = 0;
  reply = (b) => (toolResults(b).length < 2 ? { bash: 'node -e "console.log(40+2)"' } : { text: 'Done.' });
  const { id } = P.startJob(owner, bot, 'Sums', 'Add them up.');
  const first = await question(id);
  assert.match(first.title, /run a command for “Sums”/);
  assert.match(first.detail, /it runs node[\s\S]*console\.log\(40\+2\)/);
  await new Promise((ok) => setTimeout(ok, 500));
  assert.equal(asked.length, 1, 'nothing ran while it was open');
  resolveApproval(owner, first.id, 'allow');
  await until('the first step', () => asked.length === 2);
  assert.match(lastResult(), /42/);
  const second = await question(id);
  assert.notEqual(second.id, first.id, 'the same command asks again');
  resolveApproval(owner, second.id, 'deny');
  assert.equal((await ended(id)).status, 'done');
  assert.match(lastResult(), /did not allow this/);
});

test('“always” covers the rest of that job, but never Bot HQ’s own files', async () => {
  asked.length = 0;
  const cmds = ['node -e "console.log(1)"', 'node -e "console.log(2)"', `cat ${process.env.DB_PATH!.replace(/\\/g, '/')}`];
  reply = (b) => { const n = toolResults(b).length; return n < cmds.length ? { bash: cmds[n] } : { text: 'Done.' }; };
  const { id } = P.startJob(owner, bot, 'Trusted', 'Go.');
  resolveApproval(owner, (await question(id)).id, 'always');
  assert.equal((await ended(id)).status, 'done');
  assert.match(lastResult(), /never allows this/);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM policies WHERE tool LIKE 'gate:%'").get() as any).n, 0);
  reply = (b) => (toolResults(b).length ? { text: 'x' } : { bash: cmds[0] });
  const next = P.startJob(owner, bot, 'Next', 'Go.');
  await question(next.id);
  await P.stopJob(bot, next.id);
  assert.equal(openApprovals(owner).length, 0, 'stopping takes the question away');
});

test('pausing holds a job at its next step; the Jobs page shows, resumes and stops it', async () => {
  asked.length = 0;
  reply = (b) => (toolResults(b).length ? { text: 'Done.' } : { bash: 'echo go >> paused.log' });
  const log = path.join(LIB_ROOT, bot, 'paused.log');
  const { id } = P.startJob(owner, bot, 'Hold me', 'Go.');
  assert.equal((await call(gateApi, outside, `/jobs/${id}/pause`, 'POST')).status, 404, 'not by another account');
  assert.equal(((await (await call(gateApi, owner, `/jobs/${id}/pause`, 'POST')).json()) as any).job.paused, true);
  await until('the model to answer', () => asked.length === 1);
  await new Promise((ok) => setTimeout(ok, 700));
  assert.ok(!fs.existsSync(log), 'the step waits');
  const page = await (await call(gateApi, owner, '/')).json() as any;
  assert.deepEqual(page.open.map((j: any) => [j.id, j.kind, j.status, j.paused]), [[id, 'durable', 'running', true]]);
  await call(gateApi, owner, `/jobs/${id}/resume`, 'POST');
  assert.equal((await ended(id)).status, 'done');
  assert.equal(fs.readFileSync(log, 'utf8').trim(), 'go');
  const again = P.startJob(owner, bot, 'Drop me', 'Go.');
  await call(gateApi, owner, `/jobs/${again.id}/pause`, 'POST');
  assert.equal(((await (await call(gateApi, owner, `/jobs/${again.id}/stop`, 'POST')).json()) as any).job.status, 'stopped');
  assert.equal(P.getJob(bot, again.id).status, 'stopped');
  assert.equal((await call(gateApi, owner, `/jobs/${again.id}/resume`, 'POST')).status, 409);
});

test('stopping: the job ends as stopped, once, and the bot is not told', async () => {
  reply = () => 'hang';
  told.length = 0; asked.length = 0;
  const { id } = P.startJob(owner, bot, 'Forever', 'Never ends.');
  await until('the model to be asked', () => asked.length);
  assert.equal((await call(hermesPiApi, outside, `/jobs/${id}/stop`, 'POST')).status, 404, 'not by another account');
  const r = await (await call(hermesPiApi, owner, `/jobs/${id}/stop`, 'POST')).json() as any;
  assert.equal(r.job.status, 'stopped');
  await until('the worker to drop its call', () => waiting === 0, 5000);
  assert.equal((await call(hermesPiApi, owner, `/jobs/${id}/stop`, 'POST')).status, 409);
  // At once, before the worker has even opened the conversation.
  const quick = P.startJob(owner, bot, 'Quick', 'Stopped straight away.');
  assert.equal((await P.stopJob(bot, quick.id)).status, 'stopped');
  await new Promise((ok) => setTimeout(ok, 300));
  assert.equal(P.getJob(bot, quick.id).status, 'stopped');
  assert.deepEqual(told, []);
});

test('a few jobs at a time, and removing the bot stops them', async () => {
  reply = () => 'hang';
  for (let i = 0; i < P.DURABLE_LIMITS.open; i++) P.startJob(owner, bot, `Job ${i}`, 'Never ends.');
  await until('all of them to be at work', () => waiting === P.DURABLE_LIMITS.open);
  assert.throws(() => P.startJob(owner, bot, 'One more', 'x'), /at a time/);
  assert.equal((await call(api, owner, `/bots/${bot}`, 'DELETE')).status, 200);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM durable_jobs').get() as any).n, 0);
  await until('the worker to drop its calls', () => waiting === 0, 5000);
  asked.length = 0;
  await new Promise((ok) => setTimeout(ok, 1500));
  assert.equal(asked.length, 0, 'nothing goes on for a bot that is gone');
});

test('an existing Grok Central is renamed once; a lead with a name of its own keeps it', async () => {
  const add = (id: string, user: string, name: string) => db.prepare('INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,central,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,1,?,?)').run(id, user, name, '', '', '', 'blob', 'black', 'personal', now(), now());
  add('lead_a', owner, 'Grok Central'); add('lead_b', outside, 'Captain');
  const again = spawn(process.execPath, ['--import', 'tsx', '-e', "import('./src/db.ts').then(() => process.exit(0))"], { cwd: fileURLToPath(new URL('..', import.meta.url)), env: process.env, stdio: 'inherit' });
  children.push(again);
  assert.equal(await new Promise((ok) => again.once('exit', ok)), 0);
  const name = (id: string) => (db.prepare('SELECT name FROM bots WHERE id=?').get(id) as any).name;
  assert.deepEqual([name('lead_a'), name('lead_b')], ['Bot Central', 'Captain']);
});
