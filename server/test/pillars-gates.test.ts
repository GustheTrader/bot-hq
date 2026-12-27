import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// A stand-in for the free model so evals and distillation run offline and deterministically.
type ChatBody = { messages?: { role: string; content: string }[] };
let modelHandler: (body: ChatBody) => string = (body) => {
  const sys = String(body?.messages?.[0]?.content ?? '');
  if (/grade one answer/i.test(sys)) return 'PASS looks right';
  if (/standing rules/i.test(sys)) return 'Always include the order number in replies\nBe brief when answering';
  return 'yes — done';
};
let modelDelay = 0;
let modelCalls = 0;
const fake = http.createServer((req, res) => {
  let data = '';
  req.on('data', (c) => (data += c));
  req.on('end', () => {
    modelCalls++;
    let body: ChatBody = {};
    try { body = JSON.parse(data || '{}'); } catch { /* not json */ }
    const content = modelHandler(body);
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage: { total_tokens: 12 } }));
    }, modelDelay);
  });
});
await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
after(() => fake.close());
const fakeUrl = `http://127.0.0.1:${(fake.address() as any).port}/v1`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pillars-gates-'));
test.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* still open on Windows */ } });
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.PROVIDER_KEYS_FILE = path.join(dir, 'provider-keys.json');
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.SESSION_SECRET = 'test-secret';
process.env.ORGO_API_KEY = 'test';
process.env.OLLAMA_API_KEY = 'test-ollama-key';
process.env.OLLAMA_CLOUD_URL = fakeUrl;
process.env.FREE_FALLBACK = 'none';
delete process.env.USD_PER_MTOK_IN;
delete process.env.USD_PER_MTOK_OUT;

const { db, now } = await import('../src/db.js');
const { newId } = await import('../src/lib/ids.js');
const A = await import('../src/access.js');
const PR = await import('../src/privacy.js');
const E = await import('../src/evals.js');
const SV = await import('../src/skill-versions.js');
const SS = await import('../src/space-secrets.js');
const L = await import('../src/learnings.js');
const B = await import('../src/board.js');
const S = await import('../src/spaces.js');
const P = await import('../src/projects.js');
const T = await import('../src/lib/telemetry.js');
const { policyCatalog, TOOLS } = await import('../src/agent/tools.js');

function mkUser(): string {
  const id = newId('usr');
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.com`, id, now());
  return id;
}
function mkBot(userId: string, name: string, opts: { kind?: string; spaceId?: string | null } = {}): string {
  const id = newId('bot');
  db.prepare('INSERT INTO bots(id,user_id,name,avatar_shape,avatar_color,mode,kind,space_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id, userId, name, 'blob', 'blue', 'personal', opts.kind ?? 'agent', opts.spaceId ?? null, now(), now());
  return id;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const count = (sql: string, ...args: any[]) => (db.prepare(sql).get(...args) as any).n as number;

// ---------- access: roles, spending, budget ----------

test('roles: the owner is never a member row; members default to editor and degrade to viewer; atLeast is ordered', () => {
  const owner = mkUser();
  const member = mkUser();
  assert.equal(A.roleOf(owner, owner), 'owner');
  assert.equal(A.atLeast('owner', 'editor'), true);
  assert.equal(A.atLeast('editor', 'viewer'), true);
  assert.equal(A.atLeast('viewer', 'editor'), false);
  assert.equal(A.atLeast('viewer', 'viewer'), true);
  db.prepare('INSERT INTO workspace_members(user_id, workspace_id, added_at) VALUES (?,?,?)').run(member, owner, now());
  assert.equal(A.roleOf(owner, member), 'editor');
  assert.doesNotThrow(() => A.requireEditor(owner, member, 'save settings'));
  A.setRole(owner, member, 'viewer');
  assert.equal(A.roleOf(owner, member), 'viewer');
  assert.throws(() => A.requireEditor(owner, member, 'save settings'), A.AccessError);
  assert.deepEqual([...A.memberRoles(owner).entries()], [[member, 'viewer']]);
  assert.throws(() => A.setRole(owner, member, 'owner'), /editor or viewer/);
  assert.throws(() => A.setRole(owner, mkUser(), 'editor'), /not a member/);
  A.setRole(owner, member, 'editor');
  assert.doesNotThrow(() => A.requireEditor(owner, member));
});

test('member caps live on the membership and are owner-set only for members', () => {
  const owner = mkUser();
  const member = mkUser();
  db.prepare('INSERT INTO workspace_members(user_id, workspace_id, added_at) VALUES (?,?,?)').run(member, owner, now());
  assert.equal(A.memberCap(owner, member), 0);
  A.setMemberCap(owner, member, 25);
  assert.equal(A.memberCap(owner, member), 25);
  A.setMemberCap(owner, member, null);
  assert.equal(A.memberCap(owner, member), 0);
  A.setMemberCap(owner, member, -5);
  assert.equal(A.memberCap(owner, member), 0);
  assert.throws(() => A.setMemberCap(owner, mkUser(), 10), /not a member/);
});

test('usage events accumulate: explicit dollars, token rates from env, and clamped negative tokens', () => {
  const ws = mkUser();
  const bot = mkBot(ws, 'Worker');
  A.addUsage({ workspaceId: ws, botId: bot, inputTokens: 1000, outputTokens: 500, usd: 0.25 });
  A.addUsage({ workspaceId: ws, botId: bot, inputTokens: -50, outputTokens: -10, usd: 0.5, kind: 'tool' });
  const u = A.monthUsage(ws);
  assert.equal(u.events, 2);
  assert.equal(u.usd, 0.75);
  assert.equal(u.inputTokens, 1000);
  assert.equal(u.outputTokens, 500);
  assert.deepEqual(u.byBot, [{ botId: bot, usd: 0.75, events: 2 }]);
  assert.equal(A.monthUsage(ws, now() + 60_000).events, 0, 'nothing falls in a future window');
  assert.equal(A.memberUsage(ws).get(bot), 0.75);

  process.env.USD_PER_MTOK_IN = '2';
  process.env.USD_PER_MTOK_OUT = '10';
  try {
    assert.deepEqual([A.RATES.inputPerMTok, A.RATES.outputPerMTok], [2, 10]);
    A.addUsage({ workspaceId: ws, inputTokens: 1_000_000, outputTokens: 500_000 });
    assert.equal(A.RATES.inputPerMTok, 2);
    const after = A.monthUsage(ws);
    assert.equal(after.usd, 0.75 + 2 + 5);
  } finally {
    delete process.env.USD_PER_MTOK_IN;
    delete process.env.USD_PER_MTOK_OUT;
  }
});

test('budget: 0 is no limit, valid limits reject nonsense, alert precedes over, overBudget flips at the cap', () => {
  const ws = mkUser();
  assert.deepEqual(A.getLimit(ws), { monthlyUsd: 0, alertAt: 0.8 });
  assert.deepEqual(A.budgetState(ws), { limit: 0, spent: 0, remaining: Infinity, pct: 0, over: false, alert: false });
  assert.equal(A.overBudget(ws), false);

  assert.throws(() => A.setLimit(ws, 100_001), /implausibly large/);
  assert.deepEqual(A.setLimit(ws, -3), { monthlyUsd: 0, alertAt: 0.8 });
  const lim = A.setLimit(ws, 5, 0.5);
  assert.deepEqual(lim, { monthlyUsd: 5, alertAt: 0.5 });
  assert.equal(A.setLimit(ws, 5, 0).alertAt, 0.1, 'alert clamps to 0.1..1');
  A.setLimit(ws, 5, 0.8);

  A.addUsage({ workspaceId: ws, usd: 3 });
  let b = A.budgetState(ws);
  assert.deepEqual([b.pct, b.alert, b.over, b.remaining], [0.6, false, false, 2]);
  A.addUsage({ workspaceId: ws, usd: 1 });
  b = A.budgetState(ws);
  assert.deepEqual([b.pct, b.alert, b.over, b.remaining], [0.8, true, false, 1]);
  A.addUsage({ workspaceId: ws, usd: 1.5 });
  b = A.budgetState(ws);
  assert.deepEqual([b.over, b.remaining, b.spent], [true, 0, 5.5]);
  assert.equal(A.overBudget(ws), true);
});

test('usage history fills empty days, runs oldest first, and ends on today', () => {
  const ws = mkUser();
  A.addUsage({ workspaceId: ws, usd: 0.4, inputTokens: 10, outputTokens: 5 });
  const out = A.listUsageHistory(ws, 4);
  assert.equal(out.length, 4);
  const today = new Date(now()).toISOString().slice(0, 10);
  assert.equal(out[3].date, today);
  assert.equal(out[3].usd, 0.4);
  assert.equal(out[3].tokens, 15);
  assert.deepEqual(out.slice(0, 3).map((d) => d.usd), [0, 0, 0]);
  for (let i = 1; i < out.length; i++) assert.ok(out[i].date > out[i - 1].date);
});

// ---------- privacy: trace mode, export, erase, retention ----------

test('privacy defaults to full traces kept forever and validates changes', () => {
  const ws = mkUser();
  assert.deepEqual(PR.getPrivacy(ws), { traceMode: 'full', retentionDays: 0, updatedAt: null });
  assert.throws(() => PR.setPrivacy(ws, { traceMode: 'verbose' }), PR.PrivacyError);
  assert.throws(() => PR.setPrivacy(ws, { retentionDays: -1 }), PR.PrivacyError);
  assert.throws(() => PR.setPrivacy(ws, { retentionDays: 3651 }), PR.PrivacyError);
  assert.throws(() => PR.setPrivacy(ws, { retentionDays: Number.NaN }), PR.PrivacyError);
  const red = PR.setPrivacy(ws, { traceMode: 'redacted' });
  assert.equal(red.traceMode, 'redacted');
  assert.equal(red.retentionDays, 0);
  assert.ok(red.updatedAt && red.updatedAt > 0);
  const kept = PR.setPrivacy(ws, { retentionDays: 30.4 });
  assert.deepEqual([kept.traceMode, kept.retentionDays], ['redacted', 30]);
  assert.equal(PR.getPrivacy(ws).retentionDays, 30);
  assert.equal(PR.auditPolicy(ws), 'redacted');
  assert.equal(PR.auditPolicy(null), 'full');
});

test('audit writes honour the trace mode: off skips the row, redacted drops detail, full keeps it', () => {
  const ws = mkUser();
  T.audit({ userId: ws, actor: 'user', action: 'test.full', detail: { a: 1, note: 'ok' }, span: null });
  let row = db.prepare("SELECT outcome, detail FROM audit_log WHERE user_id=? AND action='test.full'").get(ws) as any;
  assert.deepEqual(JSON.parse(row.detail), { a: 1, note: 'ok' });

  PR.setPrivacy(ws, { traceMode: 'redacted' });
  T.audit({ userId: ws, actor: 'user', action: 'test.redacted', detail: { prompt: 'secret prompt' }, span: null });
  row = db.prepare("SELECT detail FROM audit_log WHERE user_id=? AND action='test.redacted'").get(ws) as any;
  assert.equal(row.detail, null);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM audit_log WHERE user_id=? AND action='test.redacted'").get(ws)!.n, 1);

  PR.setPrivacy(ws, { traceMode: 'off' });
  T.audit({ userId: ws, actor: 'user', action: 'test.off', detail: { prompt: 'x' }, span: null });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM audit_log WHERE user_id=? AND action='test.off'").get(ws)!.n, 0);

  // Rows with no workspace attached are never filtered by a workspace setting.
  T.audit({ userId: null, actor: 'system', action: 'test.global', span: null });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='test.global'").get()!.n, 1);
});

test('export returns only that workspace\'s rows; erase needs confirm and leaves cards and other workspaces alone', () => {
  const ws = mkUser();
  const other = mkUser();
  const card = B.createCard(ws, { title: 'Keep me' });
  T.audit({ userId: ws, actor: 'user', action: 'trace.a', detail: { n: 1 }, span: null });
  T.audit({ userId: ws, actor: 'user', action: 'trace.b', span: null });
  T.audit({ userId: other, actor: 'user', action: 'trace.other', span: null });

  const doc = PR.exportTrace(ws);
  assert.equal(doc.workspaceId, ws);
  assert.equal(doc.privacy.traceMode, 'full');
  assert.deepEqual(doc.rows.map((r: any) => r.action).sort(), ['trace.a', 'trace.b']);
  assert.deepEqual((doc.rows.find((r: any) => r.action === 'trace.a') as any).detail, { n: 1 });

  assert.throws(() => PR.eraseTrace(ws, 0, ''), PR.PrivacyError);
  assert.throws(() => PR.eraseTrace(ws, 0, 'yes'), /confirm='erase'/);
  assert.equal(PR.eraseTrace(ws, 0, 'erase').deleted, 2);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM audit_log WHERE user_id=?').get(ws)!.n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM audit_log WHERE user_id=?').get(other)!.n, 1);
  assert.ok(B.getCard(ws, card.id), 'erasing traces leaves board cards intact');

  const t0 = now();
  const ins = db.prepare('INSERT INTO audit_log(at,user_id,actor,action,outcome,detail) VALUES (?,?,?,?,?,?)');
  ins.run(t0 - 5000, ws, 'user', 'old', null, null);
  ins.run(t0, ws, 'user', 'fresh', null, null);
  assert.equal(PR.eraseTrace(ws, t0 - 1000, 'erase').deleted, 1);
  assert.deepEqual((db.prepare('SELECT action FROM audit_log WHERE user_id=?').all(ws) as any[]).map((r) => r.action), ['fresh']);
});

test('pruneByRetention removes only rows past a workspace\'s own retention; 0 keeps everything', () => {
  const short = mkUser();
  const forever = mkUser();
  PR.setPrivacy(short, { retentionDays: 2 });
  PR.setPrivacy(forever, { retentionDays: 0 });
  const ins = db.prepare('INSERT INTO audit_log(at,user_id,actor,action,outcome,detail) VALUES (?,?,?,?,?,?)');
  ins.run(now() - 3 * 86_400_000, short, 'user', 'old', null, null);
  ins.run(now() - 1000, short, 'user', 'new', null, null);
  ins.run(now() - 30 * 86_400_000, forever, 'user', 'ancient', null, null);
  PR.pruneByRetention();
  assert.deepEqual((db.prepare('SELECT action FROM audit_log WHERE user_id=?').all(short) as any[]).map((r) => r.action), ['new']);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM audit_log WHERE user_id=?').get(forever)!.n, 1);
});

// ---------- space boundaries: apps and secrets ----------

test('app allowlist: an empty list allows everything, adding one closes the workspace, slugs are validated', () => {
  const owner = mkUser();
  const other = mkUser();
  const sp = S.createSpace(owner, { name: 'Alpha' });
  const spOther = S.createSpace(other, { name: 'Beta' });
  const alphaBot = mkBot(owner, 'AlphaBot', { spaceId: sp.id });
  const soloBot = mkBot(owner, 'Solo');
  const betaBot = mkBot(other, 'BetaBot', { spaceId: spOther.id });

  assert.deepEqual(SS.listSpaceApps(owner, sp.id), []);
  assert.throws(() => SS.listSpaceApps(other, sp.id), /Workspace not found/);
  for (const bad of ['', 'a', 'Gmail!', 'has space', 'x'.repeat(42), 5]) {
    assert.throws(() => SS.setSpaceApp(owner, sp.id, bad, true), /Unknown app/);
  }
  assert.deepEqual(SS.setSpaceApp(owner, sp.id, ' Gmail ', true), ['gmail']);
  assert.deepEqual(SS.setSpaceApp(owner, sp.id, 'gmail', true), ['gmail'], 'adding twice is a no-op');
  assert.deepEqual(SS.setSpaceApp(owner, sp.id, 'slack', true), ['gmail', 'slack']);

  // With no restriction, every bot is free.
  assert.doesNotThrow(() => SS.assertAppAllowed(soloBot, 'gmail'));
  assert.doesNotThrow(() => SS.assertAppAllowed(betaBot, 'slack'));

  // Restricted: only the listed apps pass, case-insensitively.
  assert.doesNotThrow(() => SS.assertAppAllowed(alphaBot, 'gmail'));
  assert.doesNotThrow(() => SS.assertAppAllowed(alphaBot, 'GMAIL'));
  assert.throws(() => SS.assertAppAllowed(alphaBot, 'sheets'), /Alpha workspace does not allow the sheets app/);
  assert.doesNotThrow(() => SS.assertAppAllowed(betaBot, 'slack'), 'another workspace\'s restriction does not apply');

  // Emptying the list reopens the workspace.
  SS.setSpaceApp(owner, sp.id, 'gmail', false);
  SS.setSpaceApp(owner, sp.id, 'slack', false);
  assert.deepEqual(SS.listSpaceApps(owner, sp.id), []);
  assert.doesNotThrow(() => SS.assertAppAllowed(alphaBot, 'sheets'));
});

test('secrets: names validated, values encrypted and never listed, readable only from the bot\'s own workspace', () => {
  const owner = mkUser();
  const other = mkUser();
  const sp = S.createSpace(owner, { name: 'Alpha' });
  const spOther = S.createSpace(other, { name: 'Beta' });
  const alphaBot = mkBot(owner, 'AlphaBot', { spaceId: sp.id });
  const soloBot = mkBot(owner, 'Solo');
  const betaBot = mkBot(other, 'BetaBot', { spaceId: spOther.id });

  for (const name of ['', '1abc', 'has space', 'x'.repeat(81)]) {
    assert.throws(() => SS.setSpaceSecret(owner, sp.id, { name, value: 'v' }), /Name it like a variable/);
  }
  assert.throws(() => SS.setSpaceSecret(owner, sp.id, { name: 'KEY', value: '' }), /needs a value/);
  assert.throws(() => SS.setSpaceSecret(owner, sp.id, { name: 'KEY', value: 'x'.repeat(8001) }), /too long/);
  assert.throws(() => SS.setSpaceSecret(other, sp.id, { name: 'KEY', value: 'v' }), /Workspace not found/);

  const s = SS.setSpaceSecret(owner, sp.id, { name: 'STRIPE_KEY', value: 'sk_test_123', note: ' test key ' });
  assert.deepEqual(Object.keys(s).sort(), ['createdAt', 'id', 'name', 'note', 'spaceId', 'updatedAt']);
  assert.equal(s.note, 'test key');
  const raw = db.prepare('SELECT cipher, iv, tag FROM space_secrets WHERE id=?').get(s.id) as any;
  assert.ok(!raw.cipher.includes('sk_test_123') && raw.cipher.length > 10);
  assert.equal(raw.iv.length > 0 && raw.tag.length > 0, true);
  assert.ok(!JSON.stringify(SS.listSpaceSecrets(owner, sp.id)).includes('sk_test_123'), 'listings never carry the value');

  assert.deepEqual(SS.readSecretForBot(alphaBot, 'STRIPE_KEY'), { value: 'sk_test_123', space: 'Alpha' });
  assert.deepEqual(SS.secretNamesForBot(alphaBot), ['STRIPE_KEY']);
  assert.deepEqual(SS.secretNamesForBot(soloBot), []);
  assert.throws(() => SS.readSecretForBot(soloBot, 'STRIPE_KEY'), /No secret named “STRIPE_KEY” in the general secrets/);
  assert.throws(() => SS.readSecretForBot(betaBot, 'STRIPE_KEY'), /No secret named/);
  assert.throws(() => SS.readSecretForBot(alphaBot, 'MISSING'), /No secret named/);

  // Saving the same name updates the value in place rather than adding a row.
  const updated = SS.setSpaceSecret(owner, sp.id, { name: 'STRIPE_KEY', value: 'sk_live_next' });
  assert.equal(updated.id, s.id);
  assert.equal(SS.listSpaceSecrets(owner, sp.id).length, 1);
  assert.equal(SS.readSecretForBot(alphaBot, 'STRIPE_KEY').value, 'sk_live_next');

  assert.equal(SS.deleteSpaceSecret(owner, sp.id, s.id), true);
  assert.equal(SS.deleteSpaceSecret(owner, sp.id, s.id), false);
  assert.throws(() => SS.readSecretForBot(alphaBot, 'STRIPE_KEY'), /No secret named/);
});

// ---------- evals ----------

test('eval sets: own bots only, team channels refused, names required, limits enforced', () => {
  const u = mkUser();
  const other = mkUser();
  const bot = mkBot(u, 'Helper');
  const team = mkBot(u, 'Crew', { kind: 'team' });
  const theirs = mkBot(other, 'Theirs');

  assert.throws(() => E.createEvalSet(u, { botId: team, name: 'x' }), (e: any) => e instanceof E.EvalError && e.status === 404);
  assert.throws(() => E.createEvalSet(u, { botId: theirs, name: 'x' }), /Pick one of your bots/);
  assert.throws(() => E.createEvalSet(u, { botId: bot, name: '   ' }), /Give the eval set a name/);
  const set = E.createEvalSet(u, { botId: bot, name: '  Tone\n checks  ', note: '  nightly  ' });
  assert.deepEqual([set.name, set.note, set.cases, set.lastRun], ['Tone checks', 'nightly', 0, null]);
  assert.equal(set.botId, bot);
  E.createEvalSet(u, { botId: bot, name: 'Other' });
  assert.equal(E.listEvalSets(u).length, 2);
  assert.equal(E.listEvalSets(u, bot).length, 2);
  assert.equal(E.listEvalSets(other).length, 0);
  assert.throws(() => E.getEvalSet(other, set.id), /Eval set not found/);
  assert.throws(() => E.updateEvalSet(u, set.id, { name: '' }), /Give the eval set a name/);
  assert.equal(E.updateEvalSet(u, set.id, { note: 'weekly' }).note, 'weekly');
  assert.throws(() => E.deleteEvalSet(other, set.id), /Eval set not found/);

  const capped = mkUser();
  const cbot = mkBot(capped, 'Capped');
  for (let i = 0; i < E.EVAL_LIMITS.sets; i++) E.createEvalSet(capped, { botId: cbot, name: `Set ${i}` });
  assert.throws(() => E.createEvalSet(capped, { botId: cbot, name: 'One too many' }), (e: any) => e instanceof E.EvalError && e.status === 409);
});

test('eval cases: input required, lengths capped, 25 per set, graded rules explain the expectation', () => {
  const u = mkUser();
  const other = mkUser();
  const bot = mkBot(u, 'Helper');
  const set = E.createEvalSet(u, { botId: bot, name: 'Facts' });
  assert.throws(() => E.addEvalCase(u, set.id, { input: '   ' }), /Write the input/);
  assert.throws(() => E.addEvalCase(other, set.id, { input: 'hi' }), /Eval set not found/);
  const c = E.addEvalCase(u, set.id, { input: '  ' + 'x'.repeat(5000), expect: 'y'.repeat(700) });
  assert.equal(c.input.length, E.EVAL_LIMITS.input);
  assert.equal(c.expect.length, 600);
  assert.equal(E.getEvalSet(u, set.id).cases, 1);
  assert.equal(E.deleteEvalCase(other, c.id), false);

  for (let i = 1; i < E.EVAL_LIMITS.cases; i++) E.addEvalCase(u, set.id, { input: `case ${i}` });
  assert.throws(() => E.addEvalCase(u, set.id, { input: 'overflow' }), (e: any) => e instanceof E.EvalError && e.status === 409);
  assert.equal(E.getEvalSet(u, set.id).cases, E.EVAL_LIMITS.cases);
  assert.equal(E.deleteEvalCase(u, c.id), true);
  assert.equal(E.getEvalSet(u, set.id).cases, E.EVAL_LIMITS.cases - 1);

  assert.equal(E.gradingRule(''), 'Any non-empty answer passes.');
  assert.equal(E.gradingRule('judge: is polite'), 'A model grades the answer against the criterion.');
  assert.equal(E.gradingRule('yes|no'), 'The answer must contain one of the alternatives (separated by |).');
});

test('eval run: needs a case, grades alternatives and judges, and allows only one run at a time', async () => {
  const u = mkUser();
  const bot = mkBot(u, 'Helper');
  const empty = E.createEvalSet(u, { botId: bot, name: 'Empty' });
  assert.throws(() => E.startEvalRun(u, empty.id), /Add at least one case first/);

  const set = E.createEvalSet(u, { botId: bot, name: 'Tone' });
  E.addEvalCase(u, set.id, { input: 'Say yes', expect: 'yes' });
  E.addEvalCase(u, set.id, { input: 'Say no', expect: 'no|maybe' });
  E.addEvalCase(u, set.id, { input: 'Be kind', expect: 'judge: sounds friendly' });
  E.addEvalCase(u, set.id, { input: 'Anything' });

  modelDelay = 120;
  let first: any;
  try {
    first = E.startEvalRun(u, set.id);
    assert.equal(first.status, 'running');
    assert.equal(first.total, 4);
    const again = E.startEvalRun(u, set.id);
    assert.equal(again.id, first.id, 'a second start returns the run in flight');
    let run: any = null;
    for (let i = 0; i < 100; i++) {
      run = E.getEvalSet(u, set.id).runs[0];
      if (run.status !== 'running') break;
      await sleep(40);
    }
    assert.equal(run.status, 'done');
    assert.equal(run.id, first.id);
    assert.equal(run.total, 4);
    assert.equal(run.passed, 3);
    assert.equal(run.detail.length, 4);
    assert.deepEqual(run.detail.map((r: any) => r.passed), [true, false, true, true]);
    assert.match(run.detail[0].why, /contains/);
    assert.match(run.detail[1].why, /missing/);
    assert.match(run.detail[2].why, /PASS/);
    assert.equal(run.detail[3].why, 'answered');
    assert.equal(run.endedAt > 0, true);
    assert.throws(() => E.getEvalSet(mkUser(), set.id), /Eval set not found/);
    assert.equal(E.deleteEvalSet(u, set.id), true);
    assert.throws(() => E.getEvalSet(u, set.id), /Eval set not found/);
  } finally {
    modelDelay = 0;
  }
});

// ---------- skill versions ----------

test('skill versions: unchanged saves do not duplicate, history caps at 40, restore writes the old text back', async () => {
  const u = mkUser();
  const other = mkUser();
  const bot = mkBot(u, 'Writer');
  const sid = newId('skl');
  db.prepare('INSERT INTO skills(id,bot_id,name,body,created_at) VALUES (?,?,?,?,?)').run(sid, bot, 'Brief', 'version one', now());
  assert.equal(SV.snapshotSkill(u, 'bot', { id: sid, name: 'Brief', body: '   ' }), null);
  const v1 = SV.snapshotSkill(u, 'bot', { id: sid, name: 'Brief', body: 'version one' }, 'created');
  assert.ok(v1 && v1.note === 'created');
  assert.equal(SV.snapshotSkill(u, 'bot', { id: sid, name: 'Brief', body: 'version one\r\n' }), null, 'whitespace-only change is not a version');
  await sleep(3);
  const v2 = SV.snapshotSkill(u, 'bot', { id: sid, name: 'Brief', body: 'version two' }, 'saved');
  assert.ok(v2 && v2.id !== v1.id);
  assert.deepEqual(SV.listSkillVersions(u, 'bot', sid).map((v) => v.body), ['version two', 'version one']);
  assert.deepEqual(SV.listSkillVersions(other, 'bot', sid), []);
  assert.throws(() => SV.restoreSkillVersion(other, v1.id), /Version not found/);

  const restored = SV.restoreSkillVersion(u, v1.id);
  assert.equal(restored.body, 'version one');
  assert.equal((db.prepare('SELECT body FROM skills WHERE id=?').get(sid) as any).body, 'version one');
  const list = SV.listSkillVersions(u, 'bot', sid);
  assert.equal(list.length, 3);
  assert.equal(list[0].body, 'version one');
  assert.match(list[0].note, /restored/);
  assert.deepEqual(SV.versionCounts(u, 'bot', [sid, 'nope']), { [sid]: 3 });

  // The cap drops the oldest versions, keeping the newest MAX_VERSIONS.
  const capId = newId('skl');
  db.prepare('INSERT INTO skills(id,bot_id,name,body,created_at) VALUES (?,?,?,?,?)').run(capId, bot, 'Cap', 'v0', now());
  for (let i = 0; i < SV.MAX_VERSIONS + 5; i++) {
    SV.snapshotSkill(u, 'bot', { id: capId, name: 'Cap', body: `v${i}` });
    await sleep(5);
  }
  const capped = SV.listSkillVersions(u, 'bot', capId);
  assert.equal(capped.length, SV.MAX_VERSIONS);
  assert.equal(capped[0].body, `v${SV.MAX_VERSIONS + 4}`);
  assert.deepEqual(capped.map((v) => v.body).includes('v0'), false);
});

test('project skill versions restore through the project skill record', async () => {
  const u = mkUser();
  const proj = P.createProject(u, { name: 'Launch' });
  const skill = P.addProjectSkill(u, proj.id, { name: 'Deploy', body: 'step one' });
  SV.snapshotSkill(u, 'project', { id: skill.id, name: skill.name, body: skill.body }, 'created');
  await sleep(3);
  const edited = P.updateProjectSkill(u, skill.id, { body: 'step two' });
  SV.snapshotSkill(u, 'project', { id: skill.id, name: edited.name, body: edited.body }, 'saved');
  const versions = SV.listSkillVersions(u, 'project', skill.id);
  assert.deepEqual(versions.map((v) => v.body), ['step two', 'step one']);
  const back = SV.restoreSkillVersion(u, versions[1].id);
  assert.equal(back.scope, 'project');
  assert.equal(back.body, 'step one');
  const nowSkill = P.listProjectSkills(u, proj.id)!.find((s) => s.id === skill.id)!;
  assert.equal(nowSkill.body, 'step one');
  assert.equal(SV.listSkillVersions(u, 'project', skill.id).length, 3);
});

// ---------- learned corrections ----------

test('lessons: short noise is dropped, repeats bump a count, only active lessons reach the prompt', () => {
  const u = mkUser();
  const other = mkUser();
  const bot = mkBot(u, 'Worker');
  const theirs = mkBot(other, 'Theirs');

  assert.equal(L.recordLesson(u, bot, 'fix it'), null);
  assert.equal(L.recordLesson(other, bot, 'Fix the HTML title tag please'), null);

  const first = L.recordLesson(u, bot, 'Fix the HTML title tag please', 'sendback', 'card_1');
  assert.ok(first);
  assert.deepEqual([first.active, first.timesSeen, first.source, first.cardId], [true, 1, 'sendback', 'card_1']);
  const repeat = L.recordLesson(u, bot, '  fix the   html title tag PLEASE ', 'sendback', 'card_2');
  assert.equal(repeat!.id, first.id);
  assert.equal(repeat!.timesSeen, 2);
  assert.equal(L.listLessons(u, bot).length, 1);
  assert.equal(L.listLessons(other, bot).length, 0);

  const prompt = L.lessonsPrompt(bot);
  assert.match(prompt, /Corrections you have been given/);
  assert.match(prompt, /Fix the HTML title tag please/);

  const off = L.setLessonActive(u, first.id, false);
  assert.equal(off!.active, false);
  assert.equal(L.lessonsPrompt(bot), '');
  assert.equal(L.listLessons(u, bot, true).length, 0);
  assert.equal(L.listLessons(u, bot, false).length, 1);
  assert.equal(L.setLessonActive(other, first.id, true), null);
  L.setLessonActive(u, first.id, true);
  assert.match(L.lessonsPrompt(bot), /Fix the HTML title tag please/);

  assert.equal(L.deleteLesson(other, first.id), false);
  assert.equal(L.deleteLesson(u, first.id), true);
  assert.equal(L.lessonsPrompt(bot), '');
});

test('lessons cap at MAX_LESSONS and the prompt carries only the newest PROMPT_LESSONS', () => {
  const u = mkUser();
  const bot = mkBot(u, 'Busy');
  for (let i = 0; i < L.MAX_LESSONS; i++) L.recordLesson(u, bot, `Rule number ${i} that is long enough`);
  assert.equal(L.listLessons(u, bot).length, L.MAX_LESSONS);
  const extra = L.recordLesson(u, bot, 'One more rule past the cap that is long enough');
  assert.ok(extra);
  assert.equal(L.listLessons(u, bot).length, L.MAX_LESSONS);
  assert.ok(L.listLessons(u, bot).some((l) => l.text === 'One more rule past the cap that is long enough'));

  const pbot = mkBot(u, 'Prompted');
  for (let i = 0; i < L.PROMPT_LESSONS + 2; i++) {
    const l = L.recordLesson(u, pbot, `Prompt rule ${i} which is long enough`)!;
    db.prepare('UPDATE bot_lessons SET updated_at=? WHERE id=?').run(1000 + i, l.id);
  }
  const prompt = L.lessonsPrompt(pbot);
  const lines = prompt.split('\n').filter((l) => l.startsWith('- '));
  assert.equal(lines.length, L.PROMPT_LESSONS);
  assert.ok(lines.includes('- Prompt rule 13 which is long enough'));
  assert.ok(!lines.includes('- Prompt rule 0 which is long enough'));
});

test('distill: needs three send-back reasons, stores rules switched off, and skips duplicates', async () => {
  const u = mkUser();
  const other = mkUser();
  const bot = mkBot(u, 'Reviewer');
  const reason = (text: string, at = now()) =>
    db.prepare('INSERT INTO board_moves(user_id,card_id,title,bot_id,from_stage,to_stage,actor,reason,at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(u, 'card_x', 'A card', bot, 'review', 'doing', 'user', text, at);

  assert.deepEqual(await L.distillLessons(other, bot), []);
  reason('Forgot the order number in the reply');
  reason('Tone was too formal for the customer');
  const callsBefore = modelCalls;
  assert.deepEqual(await L.distillLessons(u, bot), [], 'two reasons are not enough to generalize');
  assert.equal(modelCalls, callsBefore, 'the model is not called below the threshold');
  assert.equal(L.listLessons(u, bot).length, 0);

  reason('Reply was far too long for a text message');
  const before = modelCalls;
  const rules = await L.distillLessons(u, bot);
  assert.equal(modelCalls, before + 1);
  assert.equal(rules.length, 2);
  assert.ok(rules.every((r) => r.active === false && r.source === 'distilled'), 'distilled rules land switched off');
  assert.deepEqual(L.listLessons(u, bot).map((l) => [l.active, l.source]), [[false, 'distilled'], [false, 'distilled']]);
  assert.equal(L.lessonsPrompt(bot), '', 'switched-off rules never reach the prompt');

  const again = await L.distillLessons(u, bot);
  assert.deepEqual(again, [], 'already-known rules are not stored twice');
  assert.equal(L.listLessons(u, bot).length, 2);

  L.setLessonActive(u, rules[0].id, true);
  assert.match(L.lessonsPrompt(bot), new RegExp(rules[0].text.slice(0, 20)));

  const oldBot = mkBot(u, 'Old');
  for (let i = 0; i < 3; i++) {
    db.prepare('INSERT INTO board_moves(user_id,card_id,title,bot_id,from_stage,to_stage,actor,reason,at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(u, 'card_y', 'Old card', oldBot, 'review', 'doing', 'user', `Old reason number ${i} old enough`, now() - 10 * 86_400_000);
  }
  assert.deepEqual(await L.distillLessons(u, oldBot, 1), [], 'reasons outside the window are ignored');
});

// ---------- evidence on cards ----------

test('card evidence: ownership, kinds, defaults, size limits, bot assignment and the 20-item cap', () => {
  const u = mkUser();
  const other = mkUser();
  const card = B.createCard(u, { title: 'Ship the release' });
  const bot = mkBot(u, 'Worker');
  const otherBot = mkBot(u, 'Other');
  const botCard = B.createCard(u, { title: 'Bot work', botId: bot });

  assert.deepEqual([...B.EVIDENCE_KINDS], ['diff', 'screenshot', 'test', 'link', 'note']);
  assert.deepEqual(B.EVIDENCE_LIMITS, { perCard: 20, label: 120, body: 20_000, url: 2_000 });
  assert.throws(() => B.addEvidence(other, card.id, { body: 'x' }), /Card not found/);
  assert.throws(() => B.addEvidence(u, 'card_nope', { body: 'x' }), /Card not found/);
  assert.throws(() => B.listEvidence(u, 'card_nope'), /Card not found/);

  assert.throws(() => B.addEvidence(u, card.id, {}), /Attach something to check/);
  assert.throws(() => B.addEvidence(u, card.id, { kind: 'link', body: 'see this' }), /A link needs its address/);
  assert.throws(() => B.addEvidence(u, card.id, { url: 'javascript:alert(1)' }), /Attach something to check/);

  const unknown = B.addEvidence(u, card.id, { kind: 'video', body: '  output  ' });
  assert.equal(unknown.kind, 'note');
  assert.equal(unknown.label, 'Note');
  assert.equal(unknown.body, 'output');
  assert.equal(unknown.createdBy, 'user');

  const diff = B.addEvidence(u, card.id, { kind: 'diff', label: 'Line one\nline two', body: 'x'.repeat(21_000) });
  assert.deepEqual([diff.label, diff.body.length], ['Line one line two', B.EVIDENCE_LIMITS.body]);
  const link = B.addEvidence(u, card.id, { kind: 'link', url: 'https://example.com/run', label: 'y'.repeat(200) });
  assert.equal(link.label.length, B.EVIDENCE_LIMITS.label);
  const shot = B.addEvidence(u, card.id, { kind: 'screenshot', url: 'javascript:alert(1)', body: 'unicode' });
  assert.equal(shot.url, '');

  // A bot may attach to its own card only.
  assert.throws(() => B.addEvidence(u, card.id, { body: 'bot note' }, { kind: 'bot', botId: bot }), /not assigned to you/);
  const byBot = B.addEvidence(u, botCard.id, { kind: 'test', body: 'all green' }, { kind: 'bot', botId: bot });
  assert.equal(byBot.createdBy, `bot:${bot}`);
  assert.throws(() => B.addEvidence(u, botCard.id, { body: 'x' }, { kind: 'bot', botId: otherBot }), /not assigned to you/);

  assert.deepEqual(B.listEvidence(u, card.id).map((e) => e.kind), ['note', 'diff', 'link', 'screenshot']);

  const full = B.createCard(u, { title: 'Full card' });
  for (let i = 0; i < B.EVIDENCE_LIMITS.perCard; i++) B.addEvidence(u, full.id, { body: `proof ${i}` });
  assert.equal(B.listEvidence(u, full.id).length, 20);
  assert.throws(() => B.addEvidence(u, full.id, { body: 'one too many' }), (e: any) => /at most 20/.test(e.message) && e.status === 409);

  const first = B.listEvidence(u, card.id)[0];
  assert.equal(B.deleteEvidence(other, first.id), false);
  assert.equal(B.deleteEvidence(u, first.id), true);
  assert.equal(B.deleteEvidence(u, first.id), false);
  assert.equal(B.listEvidence(u, card.id).length, 3);
});

// ---------- policy catalog ----------

test('policy catalog lists every tool plus the code-mode switch, with defaults and stored modes', () => {
  const u = mkUser();
  const items = policyCatalog(u);
  assert.equal(items.length, TOOLS.length + 1);
  assert.deepEqual(items.map((i) => i.tool).sort(), [...TOOLS.map((t) => t.name), 'COMPOSIO_REMOTE_WORKBENCH'].sort());
  assert.ok(items.every((i) => i.title && i.description && i.group && i.defaultDecision));
  const secret = items.find((i) => i.tool === 'space_secret')!;
  assert.deepEqual([secret.group, secret.defaultDecision, secret.mode], ['Boundaries', 'ask', 'needs_approval']);
  const wb = items.find((i) => i.tool === 'COMPOSIO_REMOTE_WORKBENCH')!;
  assert.deepEqual([wb.mode, wb.defaultDecision], ['needs_approval', 'ask']);

  db.prepare('INSERT INTO policies(user_id,tool,mode) VALUES (?,?,?) ON CONFLICT(user_id,tool) DO UPDATE SET mode=excluded.mode').run(u, 'board_evidence', 'blocked');
  const after = policyCatalog(u).find((i) => i.tool === 'board_evidence')!;
  assert.equal(after.mode, 'blocked');
  assert.equal(after.defaultDecision, 'allow');
});
