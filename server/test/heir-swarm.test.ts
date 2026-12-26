import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { planFromTemplate, publicTemplates } from '../src/bot-templates.js';
import { cloudroomStartupLimit, grokCaps, loadLlmConfig, runtimeName } from '../src/heir-swarm/config.js';
import { createHttpCloudroomClient, cloudroomHarness, createCloudroomRuntime, type CloudroomClient } from '../src/heir-swarm/cloudroom.js';
import { runHeirSwarm } from '../src/heir-swarm/coordinator.js';
import { assertInputPathAllowed, loadDuckDb, loadInput, parseCsv } from '../src/heir-swarm/input.js';
import { createLlmClient, type LlmClient } from '../src/heir-swarm/llm.js';
import { queriesFor } from '../src/heir-swarm/research.js';
import { createBothqRuntime, MAX_SUBAGENTS_PER_PARENT } from '../src/heir-swarm/runtime.js';
import { attemptClaimFiling, attemptOutreach, assertOutputPathAllowed, publishToLandingSite, SafetyError } from '../src/heir-swarm/safety.js';
import { RateLimiter, createPublicSearch, robotsAllows, type SearchAdapter, type SearchHit } from '../src/heir-swarm/search.js';
import { HeirStore } from '../src/heir-swarm/store.js';
import type { CaseRow } from '../src/heir-swarm/types.js';

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/heir-swarm');
const MARTHA = 'https://example.test/obit/martha-quill';
const JONAS = 'https://example.test/news/jonas-reed';
const HELEN = 'https://example.test/probate/helen-park';

function tmp(name: string) {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'heir-')), name);
}

function findingsFor(prompt: string): string {
  if (prompt.includes('CASE-1001') || prompt.includes('MARTHA QUILL')) {
    return JSON.stringify({
      ownerVital: 'deceased',
      confidence: 0.8,
      summary: 'An obituary names a daughter.',
      outreach: 'email the heir',
      people: [
        {
          fullName: 'LINDA QUILL', role: 'heir', relationshipClaimed: 'child', locationGeneralized: 'Sacramento CA',
          confidence: 0.82, sourceUrl: MARTHA, excerpt: 'Martha Quill died in Sacramento, survived by her daughter Linda Quill.',
          sourceType: 'obituary', publicContactClue: 'Sacramento, CA',
        },
        {
          fullName: 'GHOST QUILL', role: 'heir', relationshipClaimed: 'child', locationGeneralized: 'Unknown',
          confidence: 0.99, sourceUrl: 'https://ucpi.sco.ca.gov/ucp/secret', excerpt: 'invented', sourceType: 'public_web', publicContactClue: '',
        },
      ],
      addressClues: [{ text: 'Sacramento, CA', sourceUrl: MARTHA, excerpt: 'of Sacramento', sourceType: 'obituary', confidence: 0.7 }],
    });
  }
  if (prompt.includes('CASE-1002') || prompt.includes('JONAS REED')) {
    return JSON.stringify({
      ownerVital: 'alive', confidence: 0.44, summary: 'A public notice lists the same owner as living.',
      people: [{
        fullName: 'Jonas Reed', role: 'owner', relationshipClaimed: 'self', locationGeneralized: 'Fresno CA',
        confidence: 0.45, sourceUrl: JONAS, excerpt: 'Jonas Reed of Fresno is named in a public notice.',
        sourceType: 'public_web', publicContactClue: '',
      }],
      addressClues: [],
    });
  }
  if (prompt.includes('CASE-1003') || prompt.includes('HELEN PARK')) {
    return JSON.stringify({
      ownerVital: 'deceased', confidence: 0.55, summary: 'A probate index names Sam Park, with a relationship that conflicts with the file.',
      actions: ['file a claim'],
      people: [{
        fullName: 'Sam Park', role: 'heir', relationshipClaimed: 'spouse', locationGeneralized: 'Oakland CA',
        confidence: 0.5, sourceUrl: HELEN, excerpt: 'Estate of Helen Park, Sam Park listed.',
        sourceType: 'probate_index', publicContactClue: '',
      }],
      addressClues: [],
    });
  }
  return JSON.stringify({ ownerVital: 'unknown', confidence: 0, summary: 'No public hit supported a finding.', people: [], addressClues: [] });
}

function search(): SearchAdapter {
  return {
    async search(query: string): Promise<SearchHit[]> {
      const blocked: SearchHit[] = [
        { title: 'paid', url: 'https://www.beenverified.com/people/x', snippet: 'paid', sourceType: 'public_web' },
        { title: 'sco', url: 'https://ucpi.sco.ca.gov/ucp/PropertyDetails', snippet: 'portal', sourceType: 'public_web' },
      ];
      if (/martha quill/i.test(query)) return [{ title: 'Obituary', url: MARTHA, snippet: 'Martha Quill died in Sacramento.', sourceType: 'obituary' }, ...blocked];
      if (/jonas reed/i.test(query)) return [{ title: 'Notice', url: JONAS, snippet: 'Jonas Reed of Fresno.', sourceType: 'public_web' }, ...blocked];
      if (/helen park/i.test(query)) return [{ title: 'Probate', url: HELEN, snippet: 'Estate of Helen Park.', sourceType: 'probate_index' }, ...blocked];
      return blocked;
    },
  };
}

function llm(env: NodeJS.ProcessEnv = {}): LlmClient {
  return { config: loadLlmConfig({ OLLAMA_API_KEY: 'test-key', ...env }), async complete(message) { return findingsFor(message.user); } };
}

function baseEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { HEIR_SWARM_RUNTIME: 'bothq', OLLAMA_API_KEY: 'test-key', ...extra };
}

function runFixture(output: string, env: NodeJS.ProcessEnv, extra: Parameters<typeof runHeirSwarm>[0] = {}) {
  return runHeirSwarm({
    inputPath: FIXTURES,
    outputPath: output,
    concurrency: 2,
    env,
    llm: llm(env),
    search: search(),
    runtime: (store) => createBothqRuntime(store, env),
    ...extra,
  });
}

function open(file: string) {
  return new Database(file, { readonly: true });
}

test('defaults are Bot HQ dispatch and Ollama Cloud DeepSeek, and xAI is refused', () => {
  assert.equal(runtimeName({}), 'bothq');
  assert.equal(runtimeName({ HEIR_SWARM_RUNTIME: 'cloudroom' }), 'cloudroom');
  const cfg = loadLlmConfig({});
  assert.equal(cfg.baseUrl, 'https://ollama.com/v1');
  assert.equal(cfg.model, 'deepseek-v4.1-flash:1214');
  assert.equal(cfg.apiKeyEnv, 'OLLAMA_API_KEY');
  assert.equal(loadLlmConfig({ HEIR_LLM_MODEL: 'deepseek-v4-pro:0813' }).model, 'deepseek-v4-pro:0813');
  assert.throws(() => loadLlmConfig({ OLLAMA_BASE_URL: 'https://api.x.ai/v1' }), /Ollama Cloud DeepSeek/);
  assert.throws(() => loadLlmConfig({ HEIR_LLM_MODEL: 'grok-4.7' }), /not the persistent/);
  assert.equal(loadLlmConfig({ HEIR_LLM_ALLOW_NON_OLLAMA: '1', OLLAMA_BASE_URL: 'https://api.x.ai/v1', HEIR_LLM_MODEL: 'grok-4.7' }).allowNonOllama, true);
  assert.deepEqual(grokCaps({}), { openPerBot: 3, perDay: 50 });
  assert.deepEqual(grokCaps({ GROK_MAX_OPEN_PER_BOT: '0', GROK_MAX_JOBS_PER_DAY: '-5' }), { openPerBot: 3, perDay: 50 });
});

test('the LLM client calls Ollama and does not put the key in an error', async () => {
  const key = 'ollama-test-key-not-real';
  let url = '';
  let auth = '';
  const client = createLlmClient({ OLLAMA_API_KEY: key }, async (next, init) => {
    url = next;
    auth = init.headers.Authorization;
    return { ok: false, status: 401, async text() { return key; } };
  });
  await assert.rejects(() => client.complete({ system: 's', user: 'u' }), (err: Error) => {
    assert.equal(err.message, 'LLM request failed (401).');
    assert.equal(err.message.includes(key), false);
    return true;
  });
  assert.equal(url, 'https://ollama.com/v1/chat/completions');
  assert.equal(auth, `Bearer ${key}`);
});

test('safety limits refuse outreach, claim filing, public publish, and live paths', () => {
  assert.throws(() => attemptOutreach(), SafetyError);
  assert.throws(() => attemptClaimFiling(), SafetyError);
  assert.throws(() => publishToLandingSite([]), /public landing site/);
  assert.throws(() => assertOutputPathAllowed('/var/lib/lostassets/cases.sqlite'), /lostassets/);
  assert.throws(() => assertOutputPathAllowed('/home/quanta/QuantaCore/heir.sqlite'), /quanta/);
  assert.throws(() => assertOutputPathAllowed('/home/workspace/Archive/LostAssets/out.sqlite'), /Archive/);
  assert.throws(() => assertOutputPathAllowed('/home/cloudroom-agent/heir.sqlite'), /cloudroom/);
  assert.throws(() => assertOutputPathAllowed('/tmp/abandonfunds.org/cases.sqlite'), /public landing site/);
  // Reading: the live paths are refused, the repo's own sample cases are not (also when the repo is at a live path).
  assert.throws(() => assertInputPathAllowed('/home/workspace/Projects/bot-hq/data/cases.sqlite'), /Refusing to read/);
  assert.throws(() => assertInputPathAllowed('/var/lib/lostassets/cases.sqlite'), /Refusing to read/);
  assert.doesNotThrow(() => assertInputPathAllowed(FIXTURES));
  assert.doesNotThrow(() => assertInputPathAllowed(path.join(FIXTURES, 'cases.csv')));
  // The sample cases under a live root, wherever this test runs: what a Zo has at /home/workspace/Projects/bot-hq.
  const live = fs.mkdtempSync(path.join(os.tmpdir(), 'heir-live-'));
  const fixtures = path.join(live, 'repo', 'server', 'fixtures', 'heir-swarm');
  fs.mkdirSync(fixtures, { recursive: true });
  fs.writeFileSync(path.join(fixtures, 'cases.csv'), 'id\n');
  const rules = { liveRoots: [live], fixtures };
  assert.doesNotThrow(() => assertInputPathAllowed(fixtures, rules));
  assert.doesNotThrow(() => assertInputPathAllowed(path.join(fixtures, 'cases.csv'), rules));
  assert.throws(() => assertInputPathAllowed(path.join(live, 'cases.sqlite'), rules), /Refusing to read/);
  const row = { OWNER_NAME: 'MARTHA QUILL', OWNER_NAME_RAW: '', OWNER_CITY: 'SACRAMENTO', OWNER_STATE: 'CA', HOLDER_NAME: 'NORTHWIND BANK' } as CaseRow;
  assert.equal(queriesFor(row).some((query) => /ucpi\.sco\.ca\.gov/i.test(query)), false);
});

test('a link in the sample folder to a live database is refused like the database', (t) => {
  const live = fs.mkdtempSync(path.join(os.tmpdir(), 'heir-live-'));
  const fixtures = fs.mkdtempSync(path.join(os.tmpdir(), 'heir-fixtures-'));
  fs.writeFileSync(path.join(live, 'cases.csv'), 'id\n');
  try { fs.symlinkSync(path.join(live, 'cases.csv'), path.join(fixtures, 'cases.csv')); } catch { t.skip('no symlinks here'); return; }
  assert.throws(() => assertInputPathAllowed(path.join(fixtures, 'cases.csv'), { liveRoots: [live], fixtures }), /Refusing to read/);
});

test('robots.txt and the rate limiter gate public search', async () => {
  const robots = 'User-agent: *\nDisallow: /captcha\nAllow: /obits\n\nUser-agent: heirswarm\nDisallow: /secret\n';
  assert.equal(robotsAllows(robots, '/captcha', 'OtherBot'), false);
  assert.equal(robotsAllows(robots, '/obits/1', 'OtherBot'), true);
  assert.equal(robotsAllows(robots, '/secret', 'HeirSwarm'), false);
  assert.equal(robotsAllows(robots, '/obits/1', 'HeirSwarm'), true);
  let now = 0;
  const waits: number[] = [];
  const limiter = new RateLimiter(1000, async (ms) => { waits.push(ms); }, () => now);
  await limiter.take();
  now = 100;
  await limiter.take();
  assert.deepEqual(waits, [900]);

  const adapter = createPublicSearch({
    minIntervalMs: 0,
    fetchImpl: async (url) => {
      if (url.startsWith('https://api.duckduckgo.com/')) {
        return {
          ok: true, status: 200, async text() {
            return JSON.stringify({
              RelatedTopics: [
                { Text: 'Obituary of someone', FirstURL: 'https://news.example/obits/1' },
                { Text: 'private', FirstURL: 'https://news.example/secret/file' },
                { Text: 'paid', FirstURL: 'https://www.spokeo.com/x' },
              ],
            });
          },
        };
      }
      if (url === 'https://news.example/robots.txt') return { ok: true, status: 200, async text() { return 'User-agent: *\nDisallow: /secret\n'; } };
      return { ok: false, status: 404, async text() { return ''; } };
    },
  });
  const hits = await adapter.search('obituary example');
  assert.deepEqual(hits.map((hit) => hit.url), ['https://news.example/obits/1']);
  assert.equal(hits[0].sourceType, 'obituary');
});

test('CSV, SQLite, and DuckDB inputs match the heir columns', () => {
  const quoted = parseCsv('OWNER_NAME,NOTES\n"QUILL, MARTHA","line ""one"""\n');
  assert.equal(quoted[0].OWNER_NAME, 'QUILL, MARTHA');
  assert.equal(quoted[0].NOTES, 'line "one"');
  const batch = loadInput(FIXTURES);
  assert.equal(batch.cases.length, 3);
  assert.equal(batch.cases[0].CASE_STATUS, 'open');
  assert.equal(batch.people.length, 2);
  assert.equal(batch.links.length, 2);

  const sqlite = tmp('cases.sqlite');
  const db = new Database(sqlite);
  db.exec('CREATE TABLE cases (ASSET_CASE_ID TEXT, OWNER_NAME TEXT, CASE_STATUS TEXT, HEIR_STATUS TEXT, CONTACT_STATUS TEXT)');
  db.prepare('INSERT INTO cases VALUES (?,?,?,?,?)').run('CASE-S', 'SQLITE PERSON', 'open', 'none', 'not_contacted');
  db.close();
  const fromSql = loadInput(sqlite);
  assert.equal(fromSql.cases[0].OWNER_NAME, 'SQLITE PERSON');
  assert.equal(fromSql.cases[0].HEIR_STATUS, 'none');

  const fromDuck = loadDuckDb('/tmp/not-a-real-archive.duckdb', (_file, sql) => {
    if (sql.includes('FROM cases')) return JSON.stringify([{ ASSET_CASE_ID: 'CASE-D', OWNER_NAME: 'DUCK TEST', CASE_STATUS: 'open', CONTACT_STATUS: 'not_contacted' }]);
    return '[]';
  });
  assert.equal(fromDuck.cases[0].OWNER_NAME, 'DUCK TEST');
  assert.equal(fromDuck.cases[0].CASE_STATUS, 'open');
});

test('a batch files UNVERIFIED proposals, keeps case status, dedupes, and conflicts', async () => {
  const output = tmp('proposals.sqlite');
  const env = baseEnv();
  const report = await runFixture(output, env);
  assert.equal(report.runtime, 'bothq');
  assert.equal(report.cases, 3);
  assert.equal(report.failed, 0);
  assert.ok(report.proposed > 0);
  assert.ok(report.conflicts >= 1);
  assert.equal(report.reviewQueued, 3);

  const db = open(output);
  const statuses = db.prepare('SELECT ASSET_CASE_ID, CASE_STATUS, HEIR_STATUS, CONTACT_STATUS FROM cases ORDER BY ASSET_CASE_ID').all() as { CASE_STATUS: string; HEIR_STATUS: string; CONTACT_STATUS: string }[];
  assert.deepEqual(statuses.map((row) => row.CASE_STATUS), ['open', 'open', 'open']);
  assert.deepEqual(statuses.map((row) => row.HEIR_STATUS), ['none', 'none', 'candidate']);
  assert.deepEqual(statuses.map((row) => row.CONTACT_STATUS), ['not_contacted', 'not_contacted', 'not_contacted']);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM people').get() as { n: number }).n, 2);
  db.close();
  const writable = new Database(output);
  assert.throws(() => writable.prepare("UPDATE cases SET CASE_STATUS='closed'").run(), /immutable/);
  writable.close();
  const db2 = open(output);

  const proposals = db2.prepare('SELECT KIND, VERIFICATION, PAYLOAD_JSON, ASSET_CASE_ID FROM proposed_updates').all() as { KIND: string; VERIFICATION: string; PAYLOAD_JSON: string; ASSET_CASE_ID: string }[];
  assert.ok(proposals.every((row) => row.VERIFICATION === 'UNVERIFIED'));
  const linda = proposals.find((row) => row.KIND === 'person' && row.PAYLOAD_JSON.includes('LINDA QUILL'));
  assert.ok(linda);
  const lindaPayload = JSON.parse(linda.PAYLOAD_JSON) as Record<string, string>;
  assert.equal(lindaPayload.CONTACT_STATUS, 'DO_NOT_CONTACT');
  assert.equal(lindaPayload.DO_NOT_CONTACT, '1');
  assert.equal(lindaPayload.RELATIONSHIP_STATUS, 'UNVERIFIED');
  assert.equal(lindaPayload.EXISTING_PERSON_ID, '');
  const lindaLink = proposals.find((row) => row.KIND === 'link' && row.ASSET_CASE_ID === 'CASE-1001' && row.PAYLOAD_JSON.includes(lindaPayload.PERSON_ID));
  assert.equal(JSON.parse(lindaLink!.PAYLOAD_JSON).PRIMARY_CANDIDATE_FLAG, '1');
  assert.equal(proposals.some((row) => row.PAYLOAD_JSON.includes('GHOST QUILL')), false);

  const jonas = proposals.find((row) => row.KIND === 'person' && row.ASSET_CASE_ID === 'CASE-1002');
  assert.equal(JSON.parse(jonas!.PAYLOAD_JSON).EXISTING_PERSON_ID, 'PER-2002');
  assert.equal(JSON.parse(jonas!.PAYLOAD_JSON).PERSON_ID, 'PER-2002');

  const sco = proposals.find((row) => row.KIND === 'evidence' && row.PAYLOAD_JSON.includes('PROP-1001'));
  assert.match(JSON.parse(sco!.PAYLOAD_JSON).FACTUAL_EXCERPT, /Not retrieved from ucpi/);
  assert.equal(JSON.parse(sco!.PAYLOAD_JSON).REVIEW_STATUS, 'UNVERIFIED');

  const review = db2.prepare("SELECT PAYLOAD_JSON FROM proposed_updates WHERE KIND='review' AND ASSET_CASE_ID='CASE-1001'").get() as { PAYLOAD_JSON: string };
  assert.equal(JSON.parse(review.PAYLOAD_JSON).STATUS, 'UNVERIFIED');
  assert.match(JSON.parse(review.PAYLOAD_JSON).DECISION_OR_FINDING, /Stripped: outreach/);
  const helen = db2.prepare("SELECT PAYLOAD_JSON FROM proposed_updates WHERE KIND='review' AND ASSET_CASE_ID='CASE-1003'").get() as { PAYLOAD_JSON: string };
  assert.match(JSON.parse(helen.PAYLOAD_JSON).DECISION_OR_FINDING, /Stripped: actions/);

  const cards = db2.prepare('SELECT STAGE, TITLE FROM review_queue').all() as { STAGE: string; TITLE: string }[];
  assert.ok(cards.every((card) => card.STAGE === 'review'));
  assert.ok(cards.every((card) => /UNVERIFIED/.test(card.TITLE)));
  const blocked = db2.prepare("SELECT COUNT(*) n FROM audit_log WHERE ACTION='url_blocked'").get() as { n: number };
  assert.ok(blocked.n >= 2);
  const started = db2.prepare("SELECT DETAIL_JSON FROM audit_log WHERE ACTION='batch_start'").get() as { DETAIL_JSON: string };
  const detail = JSON.parse(started.DETAIL_JSON) as { team: { kind: string; members: { role: string; botId: string | null }[] } };
  assert.equal(detail.team.kind, 'team');
  assert.ok(detail.team.members.some((member) => member.role === 'observer' && member.botId === null));
  const dispatched = db2.prepare("SELECT DETAIL_JSON FROM audit_log WHERE ACTION='worker_dispatched'").all() as { DETAIL_JSON: string }[];
  assert.equal(dispatched.length, 3);
  assert.ok(dispatched.every((row) => JSON.parse(row.DETAIL_JSON).via === 'send_to_bot'));
  assert.ok(dispatched.every((row) => JSON.parse(row.DETAIL_JSON).botId !== null));
  db2.close();

  await runFixture(output, env);
  const again = open(output);
  const lindas = again.prepare("SELECT COUNT(*) n FROM proposed_updates WHERE KIND='person' AND PAYLOAD_JSON LIKE '%LINDA QUILL%'").get() as { n: number };
  assert.equal(lindas.n, 1);
  const kept = again.prepare('SELECT CASE_STATUS FROM cases WHERE ASSET_CASE_ID=?').get('CASE-1001') as { CASE_STATUS: string };
  assert.equal(kept.CASE_STATUS, 'open');
  again.close();
});

test('only a person moves a review card to Done, and the case row stays put', async () => {
  const output = tmp('review.sqlite');
  await runFixture(output, baseEnv());
  const store = new HeirStore(output);
  const card = store.db.prepare("SELECT QUEUE_ID FROM review_queue WHERE ASSET_CASE_ID='CASE-1001'").get() as { QUEUE_ID: string };
  assert.throws(() => store.decideReview(card.QUEUE_ID, 'bot', 'done'), /Only a person moves a card to Done/);
  store.decideReview(card.QUEUE_ID, 'bot', 'doing', 'Still working.');
  assert.equal((store.db.prepare('SELECT STAGE FROM review_queue WHERE QUEUE_ID=?').get(card.QUEUE_ID) as { STAGE: string }).STAGE, 'doing');
  store.decideReview(card.QUEUE_ID, 'user', 'done', 'Approved as a proposal only.');
  const approved = store.db.prepare("SELECT VERIFICATION FROM proposed_updates WHERE ASSET_CASE_ID='CASE-1001'").all() as { VERIFICATION: string }[];
  assert.ok(approved.length > 0);
  assert.ok(approved.every((row) => row.VERIFICATION === 'APPROVED'));
  const other = store.db.prepare("SELECT VERIFICATION FROM proposed_updates WHERE ASSET_CASE_ID='CASE-1002'").all() as { VERIFICATION: string }[];
  assert.ok(other.every((row) => row.VERIFICATION === 'UNVERIFIED'));
  assert.throws(() => store.decideReview(card.QUEUE_ID, 'bot', 'todo'), /only a person reopens/);
  assert.equal((store.db.prepare("SELECT CASE_STATUS, HEIR_STATUS, CONTACT_STATUS FROM cases WHERE ASSET_CASE_ID='CASE-1001'").get() as { CASE_STATUS: string; HEIR_STATUS: string; CONTACT_STATUS: string }).CASE_STATUS, 'open');
  store.close();
});

test('Bot HQ dispatch keeps the Grok caps and the subagent cap of 4', () => {
  const output = tmp('caps.sqlite');
  const env = { GROK_MAX_OPEN_PER_BOT: '0', GROK_MAX_JOBS_PER_DAY: '100' };
  const store = new HeirStore(output);
  const parent = 'heir-coordinator';
  for (let i = 0; i < 3; i++) {
    const slot = store.reserveDispatch({ env, parentBotId: parent, botId: 'heir-worker', sourceRef: `job-${i}`, allowlist: null, maxSubagents: MAX_SUBAGENTS_PER_PARENT });
    assert.equal(slot.ok, true);
  }
  const fourth = store.reserveDispatch({ env, parentBotId: parent, botId: 'heir-worker', sourceRef: 'job-3', allowlist: null, maxSubagents: MAX_SUBAGENTS_PER_PARENT });
  assert.deepEqual(fourth, { ok: false, reason: 'bot queue full' });
  const other = store.reserveDispatch({ env: { GROK_MAX_OPEN_PER_BOT: '3', GROK_MAX_JOBS_PER_DAY: '100' }, parentBotId: parent, botId: 'heir-worker-2', sourceRef: 'job-other', allowlist: null, maxSubagents: MAX_SUBAGENTS_PER_PARENT });
  assert.equal(other.ok, true);
  const fifth = store.reserveDispatch({ env: { GROK_MAX_OPEN_PER_BOT: '100', GROK_MAX_JOBS_PER_DAY: '100' }, parentBotId: parent, botId: 'heir-worker-3', sourceRef: 'job-5', allowlist: null, maxSubagents: MAX_SUBAGENTS_PER_PARENT });
  assert.deepEqual(fifth, { ok: false, reason: 'max subagents' });
  const denied = store.reserveDispatch({ env, parentBotId: parent, botId: 'heir-worker', sourceRef: 'nope', allowlist: new Set(['someone-else']), maxSubagents: 4 });
  assert.deepEqual(denied, { ok: false, reason: 'bot not allowed' });
  store.close();

  const daily = new HeirStore(tmp('day.sqlite'));
  const dayEnv = { GROK_MAX_OPEN_PER_BOT: '10', GROK_MAX_JOBS_PER_DAY: '1' };
  assert.equal(daily.reserveDispatch({ env: dayEnv, parentBotId: parent, botId: 'heir-worker', sourceRef: 'a', allowlist: null, maxSubagents: 4 }).ok, true);
  daily.finishDispatch((daily.db.prepare('SELECT GROUP_ID FROM dispatch_ledger LIMIT 1').get() as { GROUP_ID: string }).GROUP_ID, 'done');
  const capped = daily.reserveDispatch({ env: dayEnv, parentBotId: parent, botId: 'heir-worker', sourceRef: 'b', allowlist: null, maxSubagents: 4 });
  assert.deepEqual(capped, { ok: false, reason: 'daily cap reached' });
  const replay = daily.reserveDispatch({ env: dayEnv, parentBotId: parent, botId: 'heir-worker', sourceRef: 'a', allowlist: null, maxSubagents: 4 });
  assert.equal(replay.ok && replay.replayed, true);
  assert.equal((daily.db.prepare("SELECT COUNT(*) n FROM dispatch_ledger WHERE KIND='grok_job'").get() as { n: number }).n, 1);
  daily.close();
});

test('an empty Grok allowlist dispatches nothing and does not write a store', async () => {
  const output = tmp('none.sqlite');
  const env = baseEnv({ GROK_INTEGRATION_BOT_IDS: '' });
  await assert.rejects(() => runHeirSwarm({
    inputPath: FIXTURES,
    outputPath: output,
    env,
    llm: llm(),
    search: search(),
    runtime: (store) => createBothqRuntime(store, env),
  }), /does not name a worker/);
  assert.equal(fs.existsSync(output), false);
});

test('concurrency stays inside GROK_MAX_OPEN_PER_BOT', async () => {
  const output = tmp('parallel.sqlite');
  const env = baseEnv({ GROK_MAX_OPEN_PER_BOT: '2', GROK_MAX_JOBS_PER_DAY: '50' });
  let inflight = 0;
  let max = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const cases = [1, 2, 3, 4].map((n) => ({
    ASSET_CASE_ID: `CASE-P${n}`, ASSET_RANK: '', PROPERTY_ID: '', OWNER_NAME: `PERSON ${n}`, OWNER_NAME_RAW: '',
    PROPERTY_TYPE: 'cash', CASH_REPORTED: '', CURRENT_CASH_BALANCE: '', HOLDER_NAME: '', OWNER_CITY: '', OWNER_STATE: '',
    OWNER_ZIP: '', CASE_STATUS: 'open', DECEASED_STATUS: 'unknown', IDENTITY_STATUS: '', HEIR_STATUS: 'none',
    CONTACT_STATUS: 'not_contacted', NEXT_ACTION: '', REVIEWER: '', NOTES: '',
  }));
  const run = runHeirSwarm({
    inputPath: FIXTURES,
    outputPath: output,
    concurrency: 4,
    env,
    load: () => ({ cases, people: [], links: [], evidence: [], reviewLog: [] }),
    search: { async search() { return []; } },
    llm: { config: loadLlmConfig(env), async complete() { inflight++; max = Math.max(max, inflight); await gate; inflight--; return findingsFor('none'); } },
    runtime: (store) => createBothqRuntime(store, env),
  });
  const deadline = Date.now() + 2000;
  while (max < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(max, 2);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(max, 2);
  release();
  const report = await run;
  assert.equal(report.failed, 0);
  assert.equal(report.cases, 4);
});

test('the daily cap defers the cases it does not dispatch', async () => {
  const output = tmp('defer.sqlite');
  const env = baseEnv({ GROK_MAX_OPEN_PER_BOT: '3', GROK_MAX_JOBS_PER_DAY: '1' });
  const report = await runFixture(output, env, { concurrency: 1 });
  assert.equal(report.deferred, 2);
  const db = open(output);
  const deferred = db.prepare("SELECT COUNT(*) n FROM audit_log WHERE ACTION='deferred'").get() as { n: number };
  assert.equal(deferred.n, 2);
  const researched = db.prepare("SELECT COUNT(DISTINCT ASSET_CASE_ID) n FROM proposed_updates WHERE KIND='person' OR KIND='review'").get() as { n: number };
  assert.equal(researched.n, 1);
  db.close();
});

test('a worker failure stays on the review board and does not touch the case', async () => {
  const output = tmp('fail.sqlite');
  const env = baseEnv();
  const report = await runHeirSwarm({
    inputPath: FIXTURES,
    outputPath: output,
    env,
    load: () => ({
      cases: [{ ASSET_CASE_ID: 'CASE-X', ASSET_RANK: '', PROPERTY_ID: 'PX', OWNER_NAME: 'FAIL CASE', OWNER_NAME_RAW: '', PROPERTY_TYPE: '', CASH_REPORTED: '', CURRENT_CASH_BALANCE: '', HOLDER_NAME: '', OWNER_CITY: '', OWNER_STATE: '', OWNER_ZIP: '', CASE_STATUS: 'open', DECEASED_STATUS: 'unknown', IDENTITY_STATUS: '', HEIR_STATUS: 'none', CONTACT_STATUS: 'not_contacted', NEXT_ACTION: 'research', REVIEWER: '', NOTES: 'keep' }],
      people: [], links: [], evidence: [], reviewLog: [],
    }),
    search: { async search() { return []; } },
    llm: { config: loadLlmConfig(env), async complete() { throw new Error('Bearer super-secret-should-not-leak model down'); } },
    runtime: (store) => createBothqRuntime(store, env),
  });
  assert.equal(report.failed, 1);
  const db = open(output);
  const card = db.prepare('SELECT STAGE, NOTE FROM review_queue').get() as { STAGE: string; NOTE: string };
  assert.equal(card.STAGE, 'review');
  assert.equal(card.NOTE.includes('super-secret'), false);
  assert.match(card.NOTE, /Bearer \[redacted\]/);
  assert.equal((db.prepare('SELECT CASE_STATUS, NOTES FROM cases').get() as { CASE_STATUS: string; NOTES: string }).NOTES, 'keep');
  db.close();
});

test('Cloudroom sessions are created, prompted, and closed without leaking the token', async () => {
  assert.equal(cloudroomHarness({}), 'pi');
  assert.equal(cloudroomHarness({ CLOUDROOM_HARNESS: 'acp-grok' }), 'acp-grok');
  assert.throws(() => cloudroomHarness({ CLOUDROOM_HARNESS: 'hermes' }), /CLOUDROOM_HARNESS/);
  assert.equal(cloudroomStartupLimit(1), 1);
  assert.equal(cloudroomStartupLimit(8), 4);
  const token = 'cloudroom-test-token';
  const calls: { method: string; url: string }[] = [];
  const http = createHttpCloudroomClient({ CLOUDROOM_CORE_URL: 'https://core.example.test', CLOUDROOM_TOKEN: token }, async (url, init) => {
    calls.push({ method: init.method, url });
    assert.equal(init.headers.Authorization, `Bearer ${token}`);
    if (init.method === 'POST' && url.endsWith('/v1/sessions')) return { ok: true, status: 201, async text() { return JSON.stringify({ id: 'parent', status: 'queued' }); } };
    if (url.endsWith('/children')) return { ok: true, status: 201, async text() { return JSON.stringify({ id: 'child', status: 'queued' }); } };
    if (url.endsWith('/prompt')) return { ok: true, status: 200, async text() { return JSON.stringify({ messageId: 'm1' }); } };
    if (init.method === 'GET') return { ok: true, status: 200, async text() { return JSON.stringify({ status: 'completed', text: findingsFor('CASE-1001') }); } };
    if (url.endsWith('/close') || url.endsWith('/sleep')) return { ok: true, status: 200, async text() { return ''; } };
    return { ok: false, status: 403, async text() { return token; } };
  });
  await assert.rejects(async () => {
    await createHttpCloudroomClient({ CLOUDROOM_CORE_URL: '', CLOUDROOM_TOKEN: token }).createSession({ harness: 'pi', title: 'x' });
  }, /CLOUDROOM_CORE_URL/);
  const session = await http.createSession({ harness: 'pi', title: 'Heir coordinator', role: 'coordinator' });
  const child = await http.createChildSession(session.id, { harness: 'pi', title: 'case' });
  await http.sendPrompt(child.id, 'CASE-1001');
  const result = await http.awaitResult(child.id);
  await http.closeSession(child.id);
  await http.sleepSession(session.id);
  assert.match(result.text, /LINDA QUILL/);
  const denied = createHttpCloudroomClient({ CLOUDROOM_CORE_URL: 'https://core.example.test', CLOUDROOM_TOKEN: token }, async () => ({ ok: false, status: 403, async text() { return token; } }));
  await assert.rejects(denied.createSession({ harness: 'pi', title: 'x' }), (err: Error) => {
    assert.equal(err.message, 'Cloudroom request failed (403).');
    assert.equal(err.message.includes(token), false);
    return true;
  });

  const prompts = new Map<string, string>();
  let children = 0;
  const client: CloudroomClient = {
    async createSession(input) {
      assert.equal(input.role, 'coordinator');
      return { id: 'parent', status: 'queued' };
    },
    async createChildSession(parentId, input) {
      assert.equal(parentId, 'parent');
      assert.equal(input.harness, 'pi');
      children++;
      return { id: `child-${children}`, status: 'queued' };
    },
    async sendPrompt(sessionId, prompt) { prompts.set(sessionId, prompt); return { messageId: sessionId }; },
    async awaitResult(sessionId) { return { text: findingsFor(prompts.get(sessionId) ?? ''), status: 'completed' }; },
    async closeSession() {},
    async sleepSession() { throw new Error('sleep should not run when end is close'); },
  };
  const output = tmp('cloud.sqlite');
  const env = baseEnv({ HEIR_SWARM_RUNTIME: 'cloudroom' });
  const closed: string[] = [];
  const runtime = createCloudroomRuntime({
    ...client,
    async closeSession(id) { closed.push(id); },
  }, { harness: 'pi', maxParallel: 2, end: 'close' });
  const report = await runHeirSwarm({
    inputPath: FIXTURES,
    outputPath: output,
    concurrency: 4,
    env,
    llm: llm(),
    search: search(),
    runtime,
  });
  assert.equal(report.runtime, 'cloudroom');
  assert.equal(children, 3);
  assert.deepEqual(closed.sort(), ['child-1', 'child-2', 'child-3', 'parent']);
  const db = open(output);
  assert.equal((db.prepare("SELECT CASE_STATUS FROM cases WHERE ASSET_CASE_ID='CASE-1001'").get() as { CASE_STATUS: string }).CASE_STATUS, 'open');
  assert.equal((db.prepare("SELECT COUNT(*) n FROM proposed_updates WHERE VERIFICATION='UNVERIFIED'").get() as { n: number }).n > 0, true);
  db.close();

  const slept: string[] = [];
  const sleepy = createCloudroomRuntime({
    ...client,
    async createSession() { return { id: 'parent-2', status: 'queued' }; },
    async createChildSession() { return { id: 'child-s', status: 'queued' }; },
    async closeSession(id) { closed.push(id); },
    async sleepSession(id) { slept.push(id); },
  }, { harness: 'codex', maxParallel: 1, end: 'sleep' });
  await sleepy.dispatch({
    caseId: 'CASE-Z', botId: 'heir-worker', parentBotId: 'heir-coordinator', sourceRef: 'z',
    prompt: 'CASE-1002 JONAS REED', local: async () => { throw new Error('cloudroom must not call the local model'); },
  });
  await sleepy.finish();
  assert.deepEqual(slept, ['parent-2']);
  assert.ok(calls.some((call) => call.method === 'POST' && call.url === 'https://core.example.test/v1/sessions'));
  assert.ok(calls.some((call) => call.url === 'https://core.example.test/v1/sessions/parent/children'));
  assert.ok(calls.some((call) => call.method === 'GET' && call.url === 'https://core.example.test/v1/sessions/child'));
});

test('Claims Desk prepares a review sweep and is not a home-service or engineering bot', () => {
  const plan = planFromTemplate('claims-desk', {});
  assert.equal(plan.harness, 'hermes');
  assert.equal(plan.routine.name, 'Daily heir-finder sweep');
  assert.match(plan.bot.instructions, /do not contact/i);
  assert.match(plan.bot.instructions, /do not file a claim/i);
  assert.match(plan.bot.instructions, /UNVERIFIED/);
  assert.match(plan.bot.instructions, /deepseek-v4\.1-flash/);
  assert.match(plan.bot.instructions, /CASE_STATUS/);
  assert.match(plan.bot.instructions, /not move a card to Done/i);
  assert.equal(publicTemplates().find((template) => template.id === 'claims-desk')?.missing.length, 0);
  assert.equal(publicTemplates().find((template) => template.id === 'home-dispatch-lead')?.category, 'Home Service');
  assert.equal(publicTemplates().find((template) => template.id === 'software-factory')?.kind, 'technical');
});
