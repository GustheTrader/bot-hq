import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-central-test-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.HERMES_HOME_PRIMARY = path.join(tmp, '.hermes');
process.env.ENGINES_DIR = path.join(tmp, 'engines');
process.env.GITHUB_BACKUP_DIR = path.join(tmp, 'accounts');
// No agent answers and none can start: these tests are about what Bot HQ decides.
process.env.HERMES_URL = 'http://127.0.0.1:9';
process.env.HERMES_BIN = path.join(tmp, 'no-hermes');
fs.mkdirSync(process.env.HERMES_HOME_PRIMARY, { recursive: true });
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = ''; process.env.DATA_DIR = tmp; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.ALLOWED_EMAILS = ''; process.env.MAX_BOTS = '20'; process.env.FREE_PROVIDER = 'hq-free'; process.env.FREE_FALLBACK = 'none';

const { db, now } = await import('../src/db.js');
(await import('../src/agent/subagents.js')).initSubagents();
const { grokCentralApi } = await import('../src/routes-grok-central.js');
const { api, findOrCreateUser } = await import('../src/routes.js');
const G = await import('../src/grok-central.js');
const M = await import('../src/user-models.js');
const { instructionsFor } = await import('../src/agent/prompt.js');
const { mcpApi } = await import('../src/mcp.js');
const { mcpToken } = await import('../src/engine.js');
const { createSession } = await import('../src/lib/auth.js');
const { Hono } = await import('hono');

const owner = findOrCreateUser('owner@example.com', 'Owner').id;
const outside = findOrCreateUser('out@example.com', 'Out').id;
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_member', 'member@example.com', 'Member', now());
db.prepare('INSERT INTO workspace_members(user_id, workspace_id, added_at) VALUES (?,?,?)').run('usr_member', owner, now());

const signIn = new Hono();
signIn.get('/:id', (c) => { createSession(c, c.req.param('id')); return c.text('ok'); });
const call = async (app: { request: typeof api.request }, who: string, url: string, method = 'GET', body?: object) => {
  const cookie = (await signIn.request(`/${who}`)).headers.get('set-cookie')!.split(';')[0];
  return app.request(url, { method, headers: { cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
};
const row = (id: string) => db.prepare('SELECT * FROM bots WHERE id=?').get(id) as any;
const grokFile = (userId: string, v: object) => { const f = M.signInFile(userId, 'grok'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v)); };

test('before Grok is signed in there is only the sign-in: no bot can be made', async () => {
  const s = await (await call(grokCentralApi, owner, '/')).json() as any;
  assert.deepEqual([s.signedIn, s.manage, s.botId], [false, true, null]);
  assert.equal((await call(grokCentralApi, owner, '/setup', 'POST')).status, 409);
  assert.equal((await (await call(grokCentralApi, 'usr_member', '/')).json() as any).manage, false, 'a team member may not sign the owner’s Grok in');
});

test('once signed in, setup makes one bot on Grok, and only one', async () => {
  for (const id of [owner, outside]) {
    grokFile(id, { providers: { 'xai-oauth': { tokens: { access_token: 'x' } } } });
    const [a, b] = await Promise.all([call(grokCentralApi, id, '/setup', 'POST'), call(grokCentralApi, id, '/setup', 'POST')]);
    const [x, y] = [await a.json() as any, await b.json() as any];
    assert.equal(x.bot.id, y.bot.id, 'two tabs get the same bot');
    assert.equal(x.bot.central, true);
    assert.match(row(x.bot.id).model, /^grok/, 'a Grok model by name, even when no list of models could be read');
    assert.equal(row(x.bot.id).code_mode, 0, 'its tools are offered directly');
    assert.equal(row(x.bot.id).provider, 'xai-oauth', 'an outside account’s too, though its other bots use the free model');
  }
  assert.equal(row((db.prepare('SELECT id FROM bots WHERE user_id=? AND is_primary=1').get(outside) as any).id).provider, 'hq-free');
});

test('nobody can make a Bot Central, or pick a provider, through the ordinary bot route', async () => {
  const r = await (await call(api, outside, '/bots', 'POST', { name: 'Sneaky', central: { provider: 'anthropic', model: 'x' } })).json() as any;
  assert.equal(r.bot.central, false);
  assert.equal(row(r.bot.id).provider, 'hq-free');
});

test('its engine uses the Grok sign-in itself, so a refresh is never lost between copies', (t) => {
  const home = path.join(tmp, 'engine-home');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'auth.json'), '{"old":true}');
  M.linkGrokSignIn(home, owner);
  assert.equal(fs.readFileSync(path.join(home, 'auth.json.before-grok'), 'utf8'), '{"old":true}');
  if (!fs.lstatSync(path.join(home, 'auth.json')).isSymbolicLink()) { t.skip('this Windows account may not make links'); return; }
  grokFile(owner, { providers: { 'xai-oauth': { tokens: { access_token: 'refreshed' } } } });
  assert.match(fs.readFileSync(path.join(home, 'auth.json'), 'utf8'), /refreshed/);
  assert.equal(M.grokLinked(home, owner), true);
  const copied = path.join(tmp, 'engine-copy');
  fs.mkdirSync(copied);
  fs.writeFileSync(path.join(copied, 'auth.json'), '{"copy":true}');
  assert.equal(M.grokLinked(copied, owner), process.platform === 'win32', 'an engine still on a copy is started again to link it');
});

db.prepare("INSERT INTO spaces(id,user_id,name,kind,created_at,updated_at) VALUES ('elsewhere',?,'Elsewhere','business',?,?)").run(owner, now(), now());

test('the crew is listed cheapest first, with the model each really runs on', () => {
  const add = (id: string, cols: Record<string, string>) => {
    db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, owner, id, now(), now());
    for (const [k, v] of Object.entries(cols)) db.prepare(`UPDATE bots SET ${k}=? WHERE id=?`).run(v, id);
  };
  add('Coder', { harness: 'claude-code', engine: 'managed' });
  add('Writer', { engine: 'managed', space_id: 'elsewhere' });
  fs.mkdirSync(path.join(tmp, 'engines', 'Writer'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'engines', 'Writer', 'config.yaml'), 'model:\n  default: qwen3.5-coder\n  provider: ollama-cloud\n');
  const crew = G.crewFor(owner, G.centralBotId(owner)!);
  assert.deepEqual(crew.filter((c) => ['Coder', 'Writer'].includes(c.name)).map((c) => [c.name, c.model, c.tier]), [['Writer', 'qwen3.5-coder', 'open'], ['Coder', null, 'plan']]);
  assert.equal(crew[0].tier, 'open');
});

test('cost tiers', () => {
  const tier = (provider: string | null, model: string | null) => G.costTier({ provider, model });
  assert.equal(tier('openrouter', 'openai/gpt-oss-120b'), 'open');
  assert.equal(tier('openrouter', 'openai/gpt-6.1'), 'plan');
  assert.equal(tier('openrouter', 'anthropic/claude-sonnet-5-6'), 'plan');
  assert.equal(tier('hq-free', null), 'open');
  assert.equal(tier('hq-auto', null), 'unknown', 'its hard calls may go to a paid model');
  assert.equal(tier('xai-oauth', 'grok-4.6'), 'plan');
  assert.equal(tier(null, null), 'unknown');
});

test('only Bot Central is briefed to lead and offered ask_open_model', async () => {
  const lead = G.centralBotId(owner)!;
  assert.match(await instructionsFor(owner, lead), /You are Bot Central[\s\S]*Writer: qwen3\.5-coder, low cost/);
  assert.doesNotMatch(await instructionsFor(owner, 'Writer'), /You are Bot Central/);
  const tools = async (id: string) => {
    const r = await mcpApi.request(`/${id}`, { method: 'POST', headers: { authorization: `Bearer ${mcpToken(id)}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    return ((await r.json()) as any).result.tools.map((x: any) => x.name) as string[];
  };
  assert.ok((await tools(lead)).includes('ask_open_model'));
  assert.ok(!(await tools('Writer')).includes('ask_open_model'));
});

test('open-model tasks: one failure keeps the other answers, and the tokens are recorded at no cost', async () => {
  const lead = G.centralBotId(owner)!;
  const chat = async (m: any, o: any) => { if (m[1].content === 'bad') throw new Error('busy'); if (m[1].content === 'c') o.onTarget({ name: 'modal', model: 'other-model' }); o.onUsage(10, 7); return `did ${m[1].content}`; };
  const r = await G.runOpenTasks(owner, lead, ['a', 'bad', 'c'], chat as any);
  assert.match(r.output, /Task 1\ndid a[\s\S]*Task 2\nFAILED: busy[\s\S]*Task 3\n\(Answered by the backup, other-model on modal\.\)\ndid c/);
  assert.equal(r.summary, '2 of 3 tasks done');
  assert.deepEqual(db.prepare("SELECT input_tokens i, output_tokens o, usd FROM usage_events WHERE bot_id=? AND kind='open-model'").get(lead), { i: 7, o: 3, usd: 0 });
  const backup = db.prepare("SELECT input_tokens i, usd FROM usage_events WHERE bot_id=? AND kind='open-model-backup'").get(lead) as any;
  assert.ok(backup.i === 7 && backup.usd > 0, 'a backup may cost money, so it counts toward the limit');
  assert.match((await G.runOpenTasks(owner, lead, Array(7).fill('x'), chat as any)).output, /At most 6/);
  assert.match((await G.runOpenTasks(owner, lead, [], chat as any)).output, /at least one/);
});

test('the model can only be one Grok lists', async () => {
  assert.equal((await call(grokCentralApi, owner, '/model', 'PATCH', { model: 'gpt-6.1' })).status, 400);
  assert.equal((await call(grokCentralApi, owner, '/model', 'PATCH', { model: null })).status, 200);
  assert.match(row(G.centralBotId(owner)!).model, /^grok/, 'never left without one');
});

test('an outside account’s models come from its own engine, not the computer’s', async (t) => {
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: any) => {
    asked.push(String(url));
    return new Response(JSON.stringify({ providers: [{ slug: 'xai-oauth', models: ['grok-theirs'] }] }));
  });
  const { grokModelIds } = await import('../src/engine.js');
  db.prepare("UPDATE bots SET engine='managed', engine_port=9877 WHERE id=?").run(G.centralBotId(outside));
  assert.deepEqual(await grokModelIds(outside), ['grok-theirs']);
  assert.equal((await call(grokCentralApi, outside, '/model', 'PATCH', { model: null })).status, 200);
  assert.equal(row(G.centralBotId(outside)!).model, 'grok-theirs', 'the default is one this plan lists');
  // Bots of earlier tests may still be starting, and look at their own health meanwhile.
  const models = asked.filter((u) => u.endsWith('/api/model/options'));
  assert.deepEqual(models, ['http://127.0.0.1:9877/api/model/options']);
});

test('picking a model waits for an engine that was off, instead of refusing it', async (t) => {
  const { forgetEngineOptions } = await import('../src/engine.js');
  const id = G.centralBotId(outside)!;
  forgetEngineOptions(id);
  // There is no Hermes here, so the start fails and says so. The engine lists its models only from then on: a look
  // that does not wait for the start to end gets nothing.
  let startEnded = false;
  t.mock.method(console, 'warn', (...a: unknown[]) => { if (a.join(' ').startsWith(`[engine] ${id}:`)) startEnded = true; });
  t.mock.method(globalThis, 'fetch', async (url: any) => {
    if (!String(url).endsWith('/api/model/options')) throw new Error('refused');
    if (!startEnded) throw new Error('refused');
    return Response.json({ providers: [{ slug: 'xai-oauth', models: ['grok-later'] }] });
  });
  assert.equal((await call(grokCentralApi, outside, '/model', 'PATCH', { model: 'grok-later' })).status, 200);
  assert.ok(startEnded);
});

test('Bot Central can share a team chat with bots of any workspace', async () => {
  const { outsiders, teamSpace } = await import('../src/agent/rooms.js');
  const lead = G.centralBotId(owner)!;
  assert.equal(teamSpace([lead, 'Writer']), 'elsewhere');
  assert.deepEqual(outsiders([lead, 'Writer'], 'elsewhere'), []);
  assert.deepEqual(outsiders(['Coder', 'Writer'], 'elsewhere'), ['Coder']);
  const { createTeam } = await import('../src/agent/rooms.js');
  const { banksForBot } = await import('../src/memory-banks.js');
  createTeam(owner, 'Launch', { botIds: [lead, 'Writer'] });
  assert.ok(banksForBot(owner, lead).some((b) => b.layer === 'team' && b.label === 'Team Launch'), 'and use that team’s memory');
});

test('a newcomer’s Bot Central becomes a regular bot, so a workspace has one lead', async () => {
  const { addMember } = await import('../src/team-members.js');
  const [lead, theirs] = [G.centralBotId(owner)!, G.centralBotId(outside)!];
  const { resetEngineSignIn } = await import('../src/engine.js');
  const auth = path.join(tmp, 'engines', theirs, 'auth.json');
  fs.mkdirSync(path.dirname(auth), { recursive: true });
  M.linkGrokSignIn(path.dirname(auth), outside);
  assert.equal(addMember(db, owner, 'out@example.com').lead, theirs);
  assert.equal(G.centralBotId(owner), lead);
  assert.deepEqual([row(theirs).user_id, row(theirs).central, row(theirs).provider], [owner, 0, null]);
  fs.writeFileSync(M.signInFile(outside, 'grok'), '{"theirs":true}');
  await resetEngineSignIn(theirs);
  const now_ = fs.existsSync(auth) ? fs.readFileSync(auth, 'utf8') : '';
  assert.ok(!now_.includes('theirs') && (!now_ || !fs.lstatSync(auth).isSymbolicLink() || fs.realpathSync(auth) !== fs.realpathSync(M.signInFile(outside, 'grok'))), 'its engine lets go of their sign-in');
  assert.ok(fs.existsSync(M.signInFile(outside, 'grok')), 'which itself is kept');
  assert.throws(() => db.prepare('UPDATE bots SET central=1 WHERE id=?').run(theirs), /UNIQUE/);
});

test.after(() => { setTimeout(() => process.exit(process.exitCode ?? 0), 200).unref(); });

test('a Grok sign-in xAI has refused counts as signed out, so the page offers the sign-in again', async () => {
  const pool = (...status: (string | null)[]) => grokFile(owner, { credential_pool: { 'xai-oauth': status.map((last_status) => ({ access_token: 'x', last_status })) } });
  pool('dead');
  assert.equal(M.signedIn(owner, 'grok'), false);
  assert.equal((await (await call(grokCentralApi, owner, '/')).json() as any).signedIn, false);
  pool('dead', null);
  assert.equal(M.signedIn(owner, 'grok'), true, 'a new sign-in beside the dead one');
  grokFile(owner, { providers: { 'xai-oauth': { tokens: {} } } });
  assert.equal(M.signedIn(owner, 'grok'), false, 'its tokens were taken out');
});

test('a new bot’s copy of the computer’s sign-ins leaves the Grok one out', () => {
  const f = M.withoutGrok({ providers: { 'xai-oauth': {}, 'openai-codex': { a: 1 } }, credential_pool: { 'xai-oauth': [{}], openrouter: [{ b: 2 }] } });
  assert.deepEqual(f, { providers: { 'openai-codex': { a: 1 } }, credential_pool: { openrouter: [{ b: 2 }] } });
});

test('the Grok Bot link: the owner’s own bot when set, Grok’s home page for everyone else', async () => {
  const { grokBotUrl, GROK_HOME } = await import('../src/routes-grok-central.js');
  const mine = 'https://grok.com/bot/00000000-0000-4000-8000-000000000000';
  assert.equal(grokBotUrl(mine), mine);
  assert.equal(grokBotUrl(` ${mine} `), mine);
  for (const bad of [undefined, '', 'not a link', 'javascript:alert(1)', 'http://grok.com/bot/x', 'https://grok.com.example.com/', 'https://notgrok.com/', 'https://me:pw@grok.com/']) assert.equal(grokBotUrl(bad), GROK_HOME, String(bad));

  const before = process.env.GROK_BOT_URL;
  process.env.GROK_BOT_URL = mine;
  try {
    const link = async (who: string) => (await (await call(grokCentralApi, who, '/bot-link')).json() as { url: string }).url;
    assert.equal(await link(owner), mine);
    assert.equal(await link('usr_member'), GROK_HOME, 'a team member is not sent to the owner’s bot');
    assert.equal(await link(outside), GROK_HOME);
  } finally {
    if (before === undefined) delete process.env.GROK_BOT_URL; else process.env.GROK_BOT_URL = before;
  }
});
