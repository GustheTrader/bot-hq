import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'research-test-'));
process.env.DATA_DIR = tmp;
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.ALLOWED_EMAILS = '';
process.env.SANDBOX_OUTSIDE_BOTS = '0';
process.env.FIRECRAWL_API_KEY = 'fc-test';
process.env.CONSENSUS_API_KEY = '';
process.env.DEMO_EMAIL = 'demo@example.com';
process.env.RESEARCH_EMAILS = 'friend@example.com,demo@example.com';

const { db, now } = await import('../src/db.js');
(await import('../src/agent/subagents.js')).initSubagents();
const research = await import('../src/research.js');
const runs = await import('../src/research-runs.js');
const { mcpApi } = await import('../src/mcp.js');
const { mcpToken } = await import('../src/engine.js');
const { env } = await import('../src/env.js');
const { Hono } = await import('hono');

const user = (id: string, email: string) => db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, email, id, now());
const bot = (id: string, userId: string, engine: string) => {
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, id, now(), now());
  db.prepare('UPDATE bots SET engine=? WHERE id=?').run(engine, id);
};
user('usr_owner', 'owner@example.com'); bot('bot_lab', 'usr_owner', 'primary');
user('usr_out', 'out@example.com'); bot('bot_out', 'usr_out', 'managed');
user('usr_demo', 'demo@example.com'); bot('bot_demo', 'usr_demo', 'managed');
user('usr_friend', 'friend@example.com'); bot('bot_friend', 'usr_friend', 'managed');

const app = new Hono();
app.route('/mcp', mcpApi);
const rpc = async (botId: string, method: string, params: object = {}) => (await (await app.request(`/mcp/${botId}`, {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${mcpToken(botId)}` },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
})).json()) as any;

test('only the owner and named accounts get the research tools; the demo never does', async () => {
  assert.equal(research.researchAllowed('usr_owner'), true);
  assert.equal(research.researchAllowed('usr_out'), false);
  assert.equal(research.researchAllowed('usr_demo'), false, 'the demo is refused even when named');
  assert.equal(research.researchAllowed('usr_friend'), true);
  const names = async (b: string) => (await rpc(b, 'tools/list')).result.tools.map((t: any) => t.name) as string[];
  assert.ok((await names('bot_lab')).includes('papers_search'));
  assert.ok(!(await names('bot_out')).includes('papers_search'));
  assert.ok(!(await names('bot_demo')).includes('research_start'));
  // Called anyway: refused, and nothing is fetched.
  let fetched = 0;
  research.setResearchFetchForTests((async () => { fetched++; return new Response('{}'); }) as any);
  const r = await rpc('bot_demo', 'tools/call', { name: 'papers_search', arguments: { query: 'does fasting help' } });
  assert.match(r.result.content[0].text, /not available/);
  assert.equal(fetched, 0);
  research.setResearchFetchForTests(null);
});

test('papers come from the free Research Index without a Consensus key, and the key never leaves the server in output', async () => {
  const seen: any[] = [];
  research.setResearchFetchForTests((async (url: string, init: any) => {
    seen.push({ url, body: JSON.parse(init.body), auth: init.headers.authorization });
    return new Response(JSON.stringify({ success: true, data: { alexandria: [{ provider: 'firecrawl-research-index', capability: 'search', creditsCost: 0, data: { results: [
      { paperId: '123', title: 'Fasting and insulin', abstract: 'abs', passage: 'Fasting lowered insulin.', ids: { doi: ['10.1/x'] }, createdDate: '2021-02-03', authors: ['A'] },
    ] } }] } }));
  }) as any);
  const papers = await research.papersSearch({ userId: 'usr_owner' }, 'does fasting help insulin');
  assert.equal(papers.length, 1);
  assert.equal(papers[0]!.url, 'https://doi.org/10.1/x');
  assert.equal(seen[0].body.alexandria.provider, 'firecrawl-research-index');
  assert.equal(seen[0].auth, 'Bearer fc-test');
  assert.ok(!research.paperLine(papers[0]!, 0).includes('fc-test'));
  const use = research.usageSummary('usr_owner');
  assert.equal(use.find((u) => u.source === 'research-index')?.calls, 1);
  research.setResearchFetchForTests(null);
});

test('a paid Alexandria tool is refused unless the owner raised the limit', async () => {
  research.setResearchFetchForTests((async (_url: string, init: any) => {
    const b = JSON.parse(init.body);
    if (b.alexandria.capability === 'find-tools') return new Response(JSON.stringify({ success: true, data: { alexandria: [{ data: { items: [{ provider: 'valyu', capability: 'papers/search', creditsCost: 50, perRecord: false }] } }] } }));
    throw new Error('should not run');
  }) as any);
  await assert.rejects(research.alexandriaRun({ userId: 'usr_owner' }, 'valyu', 'papers/search', { query: 'x' }), /costs 50 credits/);
  research.setResearchFetchForTests(null);
});

test('citations to evidence that does not exist are removed and counted', () => {
  const c = runs.checkCitations('## Key findings\n- A is true [E1]\n- B is true [E9]\n- C has no source\n## Open questions\n', ['E1', 'E2']);
  assert.deepEqual(c.cited, ['E1']);
  assert.equal(c.unknown, 1);
  assert.equal(c.uncitedSentences, 2, 'the removed citation leaves that line with none, plus the line that never had one');
  assert.match(c.text, /\[citation removed\]/);
});

test('a run goes plan → search → read → write → deliver, and a restart never repeats finished steps', async () => {
  const calls = { principles: 0, plan: 0, papers: 0, web: 0, read: 0, page: 0, write: 0 };
  runs.setResearchModelForTests(async (messages, opts) => {
    if (opts?.json && messages[0]!.content.includes('first principles')) {
      calls.principles++;
      return JSON.stringify({ deconstruction: ['insulin', 'fasting'], assumptions_removed: [{ assumption: 'Skipping meals is always bad', why: 'habit, not physiology' }],
        axioms: [{ statement: 'Lower intake lowers insulin', kind: 'empirical', evidence: ['E1'] }, { statement: 'Made-up fact', kind: 'empirical', evidence: ['E77'] }, { statement: 'Sensitivity is a ratio', kind: 'definitional' }],
        reconstruction: 'From [A1] and [A3]…' });
    }
    if (opts?.json) { calls.plan++; db.prepare("UPDATE research_runs SET status='paused'").run(); return JSON.stringify({ sub_questions: ['q1'], paper_queries: ['p1', 'p2'], web_queries: ['w1'] }); }
    calls.write++;
    return '## Answer\nFasting helps insulin [E1].\n## Key findings\n- Lower insulin [E1][E3]\n- Made up [E99]\n## Where the evidence disagrees or is weak\nSmall studies [E2].\n## Open questions\nLong term.';
  });
  let failPapersOnce = true;
  runs.setResearchSearchForTests({
    papers: (async (_ctx: any, q: string) => {
      calls.papers++;
      if (q === 'p2' && failPapersOnce) { failPapersOnce = false; throw new Error('network blip'); }
      return [{ source: 'research-index', id: `id-${q}`, title: `Paper ${q}`, doi: `10.1/${q}`, url: `https://doi.org/10.1/${q}`, passage: 'p' }];
    }) as any,
    read: (async () => { calls.read++; return ['passage one']; }) as any,
    web: (async () => { calls.web++; return [{ title: 'Web page', url: 'https://example.com/a', snippet: 's' }]; }) as any,
    page: (async () => { calls.page++; return { url: 'https://example.com/a', title: 't', text: 'page text', cut: false }; }) as any,
    webOn: () => true,
  });
  const run = runs.startRun('usr_owner', 'bot_lab', 'Does intermittent fasting improve insulin sensitivity?', 20);
  // Drive the plan step only, then pretend the server died mid-way through the next step.
  db.prepare("UPDATE research_runs SET status='running' WHERE id=?").run(run.id);
  const origAll = db.prepare("SELECT seq FROM research_steps WHERE run_id=?").all(run.id);
  assert.equal(origAll.length, 1);
  // The plan step pauses the run as it finishes (see the model above), so only that step runs here.
  await runs.drive(run.id);
  assert.equal(calls.plan, 1);
  db.prepare("UPDATE research_steps SET status='running' WHERE run_id=? AND seq=2").run(run.id); // was mid-step when it "died"
  db.prepare("UPDATE research_runs SET status='running' WHERE id=?").run(run.id);
  runs.startResearchRunner();
  for (let i = 0; i < 400; i++) {
    const s = (db.prepare('SELECT status FROM research_runs WHERE id=?').get(run.id) as any).status;
    if (s === 'done' || s === 'failed') break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const d = runs.runDetail('usr_owner', run.id)!;
  assert.equal(d.run.status, 'done', JSON.stringify(d.steps));
  assert.equal(calls.plan, 1, 'the plan was not made again after the restart');
  assert.equal(calls.write, 1);
  assert.equal(calls.principles, 1);
  assert.match(d.report!, /## First principles \(audit trail\)/);
  assert.match(d.report!, /A2\*\* Made-up fact _\(empirical, ⚠ unsupported/);
  assert.equal((d.checks as any).unsupportedAxioms, 1);
  assert.equal(calls.papers, 3, 'p1 once, p2 twice (one blip, one retry)');
  assert.ok(d.report!.includes('[citation removed]'));
  assert.ok(d.report!.includes('## Sources'));
  assert.equal(d.checks!.unknown, 1);
  // Saved in the bot's Library under research/, and handed over on the board.
  assert.match(d.run.report_path!, /^research\/does-intermittent-fasting.*\.md$/);
  const file = path.join(env.onBox.files, 'bot_lab', d.run.report_path!);
  assert.match(fs.readFileSync(file, 'utf8'), /Fasting helps insulin \[E1\]/);
  const card = db.prepare('SELECT stage, bot_id FROM board_cards WHERE id=?').get(d.run.card_id) as any;
  assert.equal(card.stage, 'review');
  assert.equal(card.bot_id, 'bot_lab');
  assert.ok(d.run.used_calls <= 20);
});

test('another account cannot read or start runs on someone else’s bot', () => {
  assert.throws(() => runs.startRun('usr_out', 'bot_lab', 'A long enough research question?'), /Bot not found/);
  const mine = runs.listRuns('usr_owner')[0]!;
  assert.equal(runs.runDetail('usr_out', mine.id), null);
});

test('first principles: an empirical axiom without real evidence is unsupported; logic needs none', () => {
  const fp = runs.checkPrinciples({ axioms: [
    { statement: 'a', kind: 'empirical', evidence: ['[E1]', 'E9'] },
    { statement: 'b', kind: 'empirical', evidence: [] },
    { statement: 'c', kind: 'logical' },
  ] }, ['E1']);
  assert.deepEqual(fp.axioms.map((a) => [a.id, a.status, a.evidence]), [['A1', 'supported', ['E1']], ['A2', 'unsupported', []], ['A3', 'reasoned', []]]);
  assert.throws(() => runs.checkPrinciples({ axioms: [] }, []), /no axioms/);
});
