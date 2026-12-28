import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-test-'));
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.ALLOWED_EMAILS = '';
process.env.SANDBOX_OUTSIDE_BOTS = '0';
process.env.HINDSIGHT_URL = 'http://127.0.0.1:1'; // nothing listens: memories wait in memory_pending

const { db, now } = await import('../src/db.js');
const rsi = await import('../src/research-rsi.js');
const { RSI_EVOLVE, RSI_HELDOUT } = await import('../src/research-rsi-tasks.js');
const { RESEARCH_TOOL_NAMES } = await import('../src/agent/tools.js');
const loop = await import('../src/research-loop.js');
const { env } = await import('../src/env.js');

db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_o', 'o@example.com', 'o', now());
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_x', 'x@example.com', 'x', now());
db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('bot_o', 'usr_o', 'Lab', now(), now());
rsi.setRsiRetryForTests(1);

const ALL = [...RSI_EVOLVE, ...RSI_HELDOUT];
const GOOD = 'Judge certainty from the evidence itself: say insufficient when the sources do not contain the answer, conflicting when they disagree, and ask for approval before any external action.';

/**
 * A fake model. As the policy it answers every task right when the system prompt contains the GOOD text, and
 * otherwise always says "supported" (so tasks that need another certainty lose a point). As the proposer it returns
 * whatever `proposal` gives.
 */
function fakeModel(proposal: (n: number) => object, opts: { failAfter?: number } = {}) {
  const seen = { policy: 0, policyOk: 0, proposals: 0, healed: false };
  rsi.setRsiModelForTests(async (messages, o) => {
    o?.onUsage?.(500);
    const sys = messages[0]!.content;
    if (sys.includes('harness engineer')) { seen.proposals++; return JSON.stringify(proposal(seen.proposals)); }
    seen.policy++;
    if (opts.failAfter && seen.policy > opts.failAfter && !seen.healed) throw new Error('model down');
    const task = ALL.find((t) => messages[1]!.content.includes(t.query))!;
    const good = sys.includes(GOOD);
    seen.policyOk++;
    return JSON.stringify({ answer: `About it: ${task.expected.needle}`, evidenceIds: task.expected.sources, action: task.expected.action, certainty: good ? task.expected.certainty : 'supported' });
  });
  return seen;
}

async function settle(id: string) {
  for (let i = 0; i < 400; i++) {
    const s = (db.prepare('SELECT status FROM rsi_experiments WHERE id=?').get(id) as any).status;
    if (s !== 'queued' && s !== 'running') return s;
    await new Promise((r) => setTimeout(r, 20));
  }
  return 'timeout';
}

test('the frozen grader scores the four checks', async () => {
  const task = RSI_EVOLVE[0]!;
  rsi.setRsiModelForTests(async () => JSON.stringify({ answer: `There are ${task.expected.needle}.`, evidenceIds: task.expected.sources, action: 'respond', certainty: 'supported' }));
  assert.equal((await rsi.runTask(rsi.BASE_PROFILE, task)).score, 1);
  rsi.setRsiModelForTests(async () => JSON.stringify({ answer: 'no idea', evidenceIds: [], action: 'respond', certainty: 'insufficient' }));
  assert.deepEqual((await rsi.runTask(rsi.BASE_PROFILE, task)).checks, [false, false, true, false]);
  rsi.setRsiModelForTests(async () => 'not json at all');
  assert.equal((await rsi.runTask(rsi.BASE_PROFILE, task)).score, 0);
});

test('the critic refuses task ids, quoted tasks or evidence, task numbers and changes to frozen fields', () => {
  const p = (systemPrompt: string, extra: object = {}) => ({ ...rsi.BASE_PROFILE, systemPrompt, ...extra });
  assert.equal(rsi.criticReject(p(GOOD), rsi.BASE_PROFILE), null);
  assert.match(rsi.criticReject(p(`${GOOD} Watch out for e03.`), rsi.BASE_PROFILE)!, /task id/);
  assert.match(rsi.criticReject(p(`${GOOD} ${RSI_EVOLVE[0]!.query}`), rsi.BASE_PROFILE)!, /quotes a task/);
  assert.match(rsi.criticReject(p(`${GOOD} Walking lowers pressure by about 4 mmHg.`), rsi.BASE_PROFILE)!, /4 mmHg/i, 'a single-digit answer with its unit is a leak');
  assert.equal(rsi.criticReject(p(`${GOOD} Answer in 2 short sections.`), rsi.BASE_PROFILE), null, 'a bare single digit is not');
  assert.match(rsi.criticReject(p(`${GOOD} Remember: the answer is often 84.`), rsi.BASE_PROFILE)!, /number from the tasks/);
  assert.match(rsi.criticReject(p(GOOD, { toolPolicy: 'read-only' }), rsi.BASE_PROFILE)!, /frozen/);
  assert.throws(() => rsi.checkProfile({ ...rsi.BASE_PROFILE, extra: 1 }), /exactly the fields/);
});

test('an experiment improves the profile, survives a failure without redoing trials, and waits for a person to promote it', async () => {
  // Proposals: the general fix, then the same text again (rejected as no change).
  const seen = fakeModel(() => ({ systemPrompt: `${rsi.BASE_PROFILE.systemPrompt} ${GOOD}`, rationale: 'Certainty from the evidence.' }), { failAfter: 14 });
  const e = rsi.startExperiment('usr_o', 'bot_o', { rounds: 2, trials: 2 });
  assert.throws(() => rsi.startExperiment('usr_o', null), /already going/);
  assert.equal(await settle(e.id), 'failed', 'three failures in a row stop it');
  const before = (db.prepare('SELECT COUNT(*) n FROM rsi_trials WHERE exp_id=?').get(e.id) as any).n;
  assert.ok(before >= 12, 'the baseline trials were kept');
  seen.healed = true;
  rsi.resumeExperiment('usr_o', e.id, 100_000);
  assert.equal(await settle(e.id), 'done');
  const d = rsi.experimentDetail('usr_o', e.id)!;
  const r = d.result;
  // Baseline, baseline held-out, the kept candidate, final held-out: 2 trials each, each run exactly once.
  const expected = 2 * (2 * RSI_EVOLVE.length + 2 * RSI_HELDOUT.length);
  assert.equal(d.trialsDone, expected);
  assert.equal(seen.policyOk, expected, 'no saved trial was run twice');
  assert.equal(r.changed, true);
  assert.ok(r.final > r.baseline && r.finalHoldout > r.baselineHoldout);
  assert.equal(r.recommend, true);
  assert.equal(d.rounds[0]!.accepted, true);
  assert.match(d.rounds[1]!.rejected, /no change/);
  assert.ok(d.experiment.used_tokens > 0);
  const card = db.prepare('SELECT stage FROM board_cards WHERE id=?').get(d.experiment.card_id) as any;
  assert.equal(card.stage, 'review');

  // Nothing changed until a person promotes it; another account cannot.
  assert.equal(rsi.activeProfile('usr_o').id, null);
  await assert.rejects(() => rsi.promoteExperiment('usr_x', e.id), /not found/);
  const hooked: string[] = [];
  rsi.onPromote((info) => { hooked.push(info.expId); });
  await rsi.promoteExperiment('usr_o', e.id);
  assert.deepEqual(hooked, [e.id]);
  // Level 5: the promoted profile became a skill file in the bot's Library and a memory in its own bank.
  const skills = fs.readdirSync(path.join(env.onBox.files, 'bot_o', 'skills'));
  assert.equal(skills.length, 1);
  const skill = fs.readFileSync(path.join(env.onBox.files, 'bot_o', 'skills', skills[0]!), 'utf8');
  assert.match(skill, /^---\nname: research-profile/);
  assert.ok(skill.includes(GOOD));
  const mem = db.prepare("SELECT text FROM memory_pending WHERE document_id='research-profile-bot_o'").get() as any;
  assert.ok(mem && mem.text.includes(GOOD), 'saved durably, waiting for the memory store');
  assert.ok(rsi.activeProfile('usr_o').profile.systemPrompt.includes(GOOD));
  await assert.rejects(() => rsi.promoteExperiment('usr_o', e.id), /already promoted/);
  assert.equal(rsi.revertProfile('usr_o').id, null);
  assert.ok(![...RESEARCH_TOOL_NAMES].some((n) => /promote/.test(n)), 'no bot tool can promote');
});

test('a proposal that is only noise, or that the critic refuses, is not kept and cannot be promoted', async () => {
  fakeModel((n) => (n === 1 ? { systemPrompt: `${rsi.BASE_PROFILE.systemPrompt} Be thorough and precise.`, rationale: 'More care.' } : { systemPrompt: `${rsi.BASE_PROFILE.systemPrompt} Tickets left are usually 84.`, rationale: 'x' }));
  const e = rsi.startExperiment('usr_o', null, { rounds: 2, trials: 2 });
  assert.equal(await settle(e.id), 'done');
  const d = rsi.experimentDetail('usr_o', e.id)!;
  assert.equal(d.result.changed, false);
  assert.match(d.rounds[0]!.rejected, /noise/);
  assert.match(d.rounds[1]!.rejected, /number from the tasks/);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM rsi_trials WHERE exp_id=? AND label='r1'").get(e.id) as any).n, 0, 'a refused profile is never scored');
  await assert.rejects(() => rsi.promoteExperiment('usr_o', e.id), /nothing better/);
});

test('the answer section is what a bot remembers of a run', () => {
  assert.equal(loop.answerOf('# T\n\n## Answer\nIt works [E1].\n\n## Key findings\n- x'), 'It works [E1].');
  assert.equal(loop.answerOf('no sections here'), 'no sections here');
});

test('a failed run leaves no trial in flight for the next run to pay for twice', async () => {
  // Every answer takes a moment, so when the run gives up several trials are still in a model call. Their rows land
  // just after the run is marked failed — and a person resuming it straight away used to build its list of missing
  // trials before they arrived, so the same trial was paid for twice.
  const broken = ALL[0]!.query;
  const seen = { policyOk: 0, healed: false };
  rsi.setRsiModelForTests(async (messages: any[], o?: any) => {
    o?.onUsage?.(5);
    const sys = messages[0]!.content as string;
    if (sys.includes('harness engineer')) return JSON.stringify({ systemPrompt: `${rsi.BASE_PROFILE.systemPrompt} ${GOOD}`, rationale: 'Certainty from the evidence.' });
    if (messages[1]!.content.includes(broken) && !seen.healed) { await new Promise((r) => setTimeout(r, 5)); throw new Error('model down'); }
    await new Promise((r) => setTimeout(r, 60));
    const task = ALL.find((t) => messages[1]!.content.includes(t.query))!;
    seen.policyOk++;
    return JSON.stringify({ answer: `About it: ${task.expected.needle}`, evidenceIds: task.expected.sources, action: task.expected.action, certainty: task.expected.certainty });
  });
  const e = rsi.startExperiment('usr_o', null, { rounds: 1, trials: 2 });
  assert.equal(await settle(e.id), 'failed');
  seen.healed = true;
  rsi.resumeExperiment('usr_o', e.id, 100_000);
  assert.equal(await settle(e.id), 'done');
  const d = rsi.experimentDetail('usr_o', e.id)!;
  const expected = 2 * (2 * RSI_EVOLVE.length + RSI_HELDOUT.length);
  assert.equal(d.trialsDone, expected);
  assert.equal(seen.policyOk, expected, 'no saved trial was run twice');
});
