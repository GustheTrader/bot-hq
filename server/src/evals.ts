import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import { freeChat } from './free-llm.js';
import { lessonsPrompt } from './learnings.js';

/**
 * Evals: saved test inputs for a bot, and runs of them, so "is this bot still good?" has an answer that does
 * not depend on the last conversation you happened to have.
 *
 * A case is an input and what a good answer has to do. `expect` is either the text the answer must contain
 * (several alternatives may be given, separated by `|`), `judge: <criterion>` to have a model grade the answer
 * against a plain-English criterion, or empty, which only asks for a non-empty answer. A run sends each input
 * through the same model the bot runs on with the bot's instructions and active corrections, and records every
 * answer so a regression is visible rather than felt.
 *
 * Runs are offline: nothing is written into a bot's conversation, and nothing here can act on the person's apps.
 */

db.exec(`CREATE TABLE IF NOT EXISTS eval_sets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS eval_sets_bot ON eval_sets(bot_id, created_at);
CREATE TABLE IF NOT EXISTS eval_cases (
  id TEXT PRIMARY KEY,
  set_id TEXT NOT NULL REFERENCES eval_sets(id) ON DELETE CASCADE,
  input TEXT NOT NULL,
  expect TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS eval_cases_set ON eval_cases(set_id, created_at);
CREATE TABLE IF NOT EXISTS eval_runs (
  id TEXT PRIMARY KEY,
  set_id TEXT NOT NULL REFERENCES eval_sets(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'running',
  total INTEGER NOT NULL DEFAULT 0,
  passed INTEGER NOT NULL DEFAULT 0,
  -- JSON: one entry per case { caseId, input, expect, output, passed, why }.
  detail TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS eval_runs_set ON eval_runs(set_id, started_at);`);

/** A run is one model call per case, so a set stays small enough to run often. */
export const EVAL_LIMITS = { sets: 50, cases: 25, input: 4_000, answer: 4_000 } as const;

const oneLine = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const block = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export interface EvalCase { id: string; setId: string; input: string; expect: string; createdAt: number }
export interface EvalResult { caseId: string; input: string; expect: string; output: string; passed: boolean; why: string }
export interface EvalRun {
  id: string; setId: string; status: 'running' | 'done' | 'error'; total: number; passed: number;
  detail: EvalResult[]; error: string | null; startedAt: number; endedAt: number | null;
}
export interface EvalSet {
  id: string; botId: string; name: string; note: string; createdAt: number; updatedAt: number;
  cases: number; lastRun: EvalRun | null;
}

const toCase = (r: any): EvalCase => ({ id: r.id, setId: r.set_id, input: r.input, expect: r.expect, createdAt: r.created_at });
const toRun = (r: any): EvalRun => ({
  id: r.id, setId: r.set_id, status: r.status, total: r.total, passed: r.passed,
  detail: safeParse(r.detail), error: r.error ?? null, startedAt: r.started_at, endedAt: r.ended_at ?? null,
});
const safeParse = (s: string): EvalResult[] => { try { const v = JSON.parse(s); return Array.isArray(v) ? v : []; } catch { return []; } };

export class EvalError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 400) { super(message); }
}

function ownSet(userId: string, setId: string): any {
  const r = db.prepare('SELECT * FROM eval_sets WHERE id=? AND user_id=?').get(setId, userId) as any;
  if (!r) throw new EvalError('Eval set not found.', 404);
  return r;
}

function lastRun(setId: string): EvalRun | null {
  const r = db.prepare('SELECT * FROM eval_runs WHERE set_id=? ORDER BY started_at DESC LIMIT 1').get(setId) as any;
  return r ? toRun(r) : null;
}

const countCases = (setId: string) => (db.prepare('SELECT COUNT(*) n FROM eval_cases WHERE set_id=?').get(setId) as any).n as number;

export function listEvalSets(userId: string, botId?: string): EvalSet[] {
  const rows = (botId
    ? db.prepare('SELECT * FROM eval_sets WHERE user_id=? AND bot_id=? ORDER BY created_at').all(userId, botId)
    : db.prepare('SELECT * FROM eval_sets WHERE user_id=? ORDER BY created_at').all(userId)) as any[];
  return rows.map((r) => ({
    id: r.id, botId: r.bot_id, name: r.name, note: r.note, createdAt: r.created_at, updatedAt: r.updated_at,
    cases: countCases(r.id), lastRun: lastRun(r.id),
  }));
}

export function getEvalSet(userId: string, setId: string): EvalSet & { caseList: EvalCase[]; runs: EvalRun[] } {
  const r = ownSet(userId, setId);
  const caseList = (db.prepare('SELECT * FROM eval_cases WHERE set_id=? ORDER BY created_at').all(setId) as any[]).map(toCase);
  const runs = (db.prepare('SELECT * FROM eval_runs WHERE set_id=? ORDER BY started_at DESC LIMIT 10').all(setId) as any[]).map(toRun);
  return { id: r.id, botId: r.bot_id, name: r.name, note: r.note, createdAt: r.created_at, updatedAt: r.updated_at, cases: caseList.length, lastRun: runs[0] ?? null, caseList, runs };
}

export function createEvalSet(userId: string, input: { botId?: unknown; name?: unknown; note?: unknown }): EvalSet {
  const botId = typeof input.botId === 'string' ? input.botId : '';
  const bot = db.prepare("SELECT id, COALESCE(kind,'agent') kind FROM bots WHERE id=? AND user_id=?").get(botId, userId) as any;
  if (!bot || bot.kind === 'team') throw new EvalError('Pick one of your bots.', 404);
  const name = oneLine(input.name, 120);
  if (!name) throw new EvalError('Give the eval set a name.');
  const n = (db.prepare('SELECT COUNT(*) n FROM eval_sets WHERE user_id=?').get(userId) as any).n;
  if (n >= EVAL_LIMITS.sets) throw new EvalError(`At most ${EVAL_LIMITS.sets} eval sets.`, 409);
  const id = newId('evs');
  const t = now();
  db.prepare('INSERT INTO eval_sets(id,user_id,bot_id,name,note,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run(id, userId, botId, name, block(input.note, 600), t, t);
  return listEvalSets(userId).find((s) => s.id === id)!;
}

export function updateEvalSet(userId: string, setId: string, patch: { name?: unknown; note?: unknown }): EvalSet {
  ownSet(userId, setId);
  if (patch.name !== undefined) {
    const name = oneLine(patch.name, 120);
    if (!name) throw new EvalError('Give the eval set a name.');
    db.prepare('UPDATE eval_sets SET name=?, updated_at=? WHERE id=?').run(name, now(), setId);
  }
  if (patch.note !== undefined) db.prepare('UPDATE eval_sets SET note=?, updated_at=? WHERE id=?').run(block(patch.note, 600), now(), setId);
  return listEvalSets(userId).find((s) => s.id === setId)!;
}

export function deleteEvalSet(userId: string, setId: string): boolean {
  ownSet(userId, setId);
  return db.prepare('DELETE FROM eval_sets WHERE id=? AND user_id=?').run(setId, userId).changes > 0;
}

export function addEvalCase(userId: string, setId: string, input: { input?: unknown; expect?: unknown }): EvalCase {
  ownSet(userId, setId);
  const text = block(input.input, EVAL_LIMITS.input);
  if (!text) throw new EvalError('Write the input the bot is tested with.');
  if (countCases(setId) >= EVAL_LIMITS.cases) throw new EvalError(`A set holds at most ${EVAL_LIMITS.cases} cases, so a run stays quick.`, 409);
  const id = newId('evc');
  db.prepare('INSERT INTO eval_cases(id,set_id,input,expect,created_at) VALUES (?,?,?,?,?)').run(id, setId, text, block(input.expect, 600), now());
  db.prepare('UPDATE eval_sets SET updated_at=? WHERE id=?').run(now(), setId);
  return toCase(db.prepare('SELECT * FROM eval_cases WHERE id=?').get(id));
}

export function deleteEvalCase(userId: string, caseId: string): boolean {
  const r = db.prepare('SELECT c.id, s.user_id FROM eval_cases c JOIN eval_sets s ON s.id=c.set_id WHERE c.id=?').get(caseId) as any;
  if (!r || r.user_id !== userId) return false;
  return db.prepare('DELETE FROM eval_cases WHERE id=?').run(caseId).changes > 0;
}

/** How a case's answer is graded; exported so the UI can explain it. */
export function gradingRule(expect: string): string {
  if (!expect.trim()) return 'Any non-empty answer passes.';
  if (/^judge:/i.test(expect.trim())) return 'A model grades the answer against the criterion.';
  return 'The answer must contain one of the alternatives (separated by |).';
}

async function grade(expect: string, output: string): Promise<{ passed: boolean; why: string }> {
  if (!expect.trim()) return { passed: output.trim().length > 0, why: output.trim() ? 'answered' : 'empty answer' };
  if (/^judge:/i.test(expect.trim())) {
    const criterion = expect.replace(/^judge:/i, '').trim();
    try {
      const verdict = await freeChat([
        { role: 'system', content: 'You grade one answer against one criterion. Reply with PASS or FAIL, then a few words of reason, on one line.' },
        { role: 'user', content: `Criterion: ${criterion}\n\nAnswer to grade:\n${output.slice(0, 3000)}` },
      ], { maxTokens: 60 });
      const ok = /^\s*pass/i.test(verdict);
      return { passed: ok, why: verdict.replace(/\s+/g, ' ').slice(0, 200) };
    } catch (e: any) {
      return { passed: false, why: `judge failed: ${String(e?.message ?? e).slice(0, 120)}` };
    }
  }
  const alts = expect.split('|').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const hay = output.toLowerCase();
  const hit = alts.find((a) => hay.includes(a));
  return { passed: !!hit, why: hit ? `contains “${hit}”` : `missing: ${alts.map((a) => `“${a}”`).join(' or ')}` };
}

/**
 * Start a run. It returns straight away and the work happens in the background; the UI polls the set. Only one
 * run per set at a time.
 */
export function startEvalRun(userId: string, setId: string): EvalRun {
  const set = ownSet(userId, setId);
  const cases = (db.prepare('SELECT * FROM eval_cases WHERE set_id=? ORDER BY created_at').all(setId) as any[]).map(toCase);
  if (!cases.length) throw new EvalError('Add at least one case first.');
  const running = db.prepare("SELECT id FROM eval_runs WHERE set_id=? AND status='running'").get(setId) as any;
  if (running) return toRun(db.prepare('SELECT * FROM eval_runs WHERE id=?').get(running.id));
  const bot = db.prepare('SELECT name, label, description, instructions FROM bots WHERE id=?').get(set.bot_id) as any;
  const lessons = lessonsPrompt(set.bot_id);
  const system = [
    `You are ${bot?.name ?? 'the bot'}${bot?.label ? `, ${bot.label}` : ''}, an AI worker.`,
    bot?.description ? `About you: ${bot.description}` : '',
    bot?.instructions ? `Instructions from your owner:\n${bot.instructions}` : '',
    lessons,
    'Answer the test input directly and completely, as you would for the owner. No preamble.',
  ].filter(Boolean).join('\n\n');
  const id = newId('evr');
  const t = now();
  db.prepare('INSERT INTO eval_runs(id,set_id,user_id,status,total,passed,detail,started_at) VALUES (?,?,?,?,?,0,?,?)')
    .run(id, setId, userId, 'running', cases.length, '[]', t);

  void (async () => {
    const results: EvalResult[] = [];
    let passed = 0;
    let failure: string | null = null;
    try {
      for (const c of cases) {
        let output = '';
        try {
          output = await freeChat([{ role: 'system', content: system }, { role: 'user', content: c.input }], { maxTokens: 700 });
        } catch (e: any) {
          failure = String(e?.message ?? e).slice(0, 300);
          results.push({ caseId: c.id, input: c.input, expect: c.expect, output: '', passed: false, why: `could not run: ${failure}` });
          continue;
        }
        const g = await grade(c.expect, output);
        if (g.passed) passed++;
        results.push({ caseId: c.id, input: c.input, expect: c.expect, output: output.slice(0, EVAL_LIMITS.answer), passed: g.passed, why: g.why });
        db.prepare('UPDATE eval_runs SET passed=?, detail=? WHERE id=?').run(passed, JSON.stringify(results), id);
      }
    } catch (e: any) {
      failure = String(e?.message ?? e).slice(0, 300);
    }
    db.prepare('UPDATE eval_runs SET status=?, passed=?, detail=?, error=?, ended_at=? WHERE id=?')
      .run(failure && !results.length ? 'error' : 'done', passed, JSON.stringify(results), failure, now(), id);
  })();

  return toRun(db.prepare('SELECT * FROM eval_runs WHERE id=?').get(id));
}
