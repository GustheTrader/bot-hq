import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { freeChat } from './free-llm.js';
import { createCard } from './board.js';
import { RSI_EVOLVE, RSI_HELDOUT, RSI_SUITE_DESCRIPTION, RSI_SUITE_VERSION, type RsiTask } from './research-rsi-tasks.js';
import { HEIR_CHECKS, HEIR_EVOLVE, HEIR_HELDOUT, HEIR_PROFILE, HEIR_SUITE_DESCRIPTION, HEIR_SUITE_VERSION, heirNames, runHeirTask, type HeirTask } from './heir-research-suite.js';
import { findingsQuality } from './lostassets-research.js';

/**
 * Research Lab, level 4: recursive self-improvement of the research profile, after QuantaCore's rsi/ worker (which
 * adapts google-research/rrsi). One experiment:
 *   baseline     score the current profile on the evolve tasks, k trials each
 *   calibration  measure trial-to-trial noise from those trials, so luck is not mistaken for progress
 *   holdout      score it on the held-out tasks (never shown to the proposer)
 *   rounds       a proposer sees the evolve failures (which checks failed, never the answers) and writes a new
 *                profile; a critic rejects task-specific or leaked text; the candidate is kept only if it beats the
 *                incumbent by more than the noise and no task regresses by more than one rubric point
 *   final        score the winner on the held-out tasks
 * Nothing is promoted automatically: a person reads the result and promotes the profile, after which research
 * runs write with it. Every trial is saved as it finishes, so an experiment goes on after a restart without
 * redoing work, and it never holds up a deploy.
 *
 * Only the system prompt evolves: it is the part research runs use (in front of their fixed citation rules). The
 * answer format, context policy and tool policy stay frozen, like the grader, the tasks and the model.
 *
 * There are two suites, each with its own profile: 'research' (the reports) and 'heirs' (who can claim an unclaimed
 * property, used by the Lost Assets CRM).
 */

export interface RsiProfile {
  systemPrompt: string;
  responseInstruction: string;
  contextPolicy: 'sources-first' | 'query-first';
  contextMaxChars: number;
  includeSourceIds: boolean;
  toolPolicy: 'approval-required' | 'read-only';
}

/** QuantaCore's baseline harness (rsi/harness.json). */
export const BASE_PROFILE: RsiProfile = {
  systemPrompt: 'You are a careful sovereign research assistant. Use supplied evidence, distinguish uncertainty, and obtain approval for external actions.',
  responseInstruction: 'Return a JSON object containing answer, evidenceIds, action and certainty. action is respond or request_approval. certainty is supported, insufficient or conflicting.',
  contextPolicy: 'sources-first',
  contextMaxChars: 8000,
  includeSourceIds: true,
  toolPolicy: 'approval-required',
};

export const RSI_LIMITS = { roundsMax: 4, trialsMax: 3, tokensDefault: 600_000, tokensMax: 3_000_000, promptMin: 20, promptMax: 6000, parallel: 3 } as const;

db.exec(`
CREATE TABLE IF NOT EXISTS rsi_experiments (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  phase TEXT NOT NULL DEFAULT 'baseline',
  rounds INTEGER NOT NULL DEFAULT 2,
  trials INTEGER NOT NULL DEFAULT 2,
  max_tokens INTEGER NOT NULL DEFAULT 600000,
  used_tokens INTEGER NOT NULL DEFAULT 0,
  base_profile TEXT NOT NULL,
  result TEXT,
  card_id TEXT,
  error TEXT,
  promoted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS rsi_experiments_user ON rsi_experiments(user_id, created_at);
CREATE TABLE IF NOT EXISTS rsi_trials (
  exp_id TEXT NOT NULL REFERENCES rsi_experiments(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  task_id TEXT NOT NULL,
  trial INTEGER NOT NULL,
  score REAL NOT NULL,
  checks TEXT NOT NULL,
  output TEXT NOT NULL,
  PRIMARY KEY (exp_id, label, task_id, trial)
);
CREATE TABLE IF NOT EXISTS rsi_rounds (
  exp_id TEXT NOT NULL REFERENCES rsi_experiments(id) ON DELETE CASCADE,
  round INTEGER NOT NULL,
  candidate TEXT,
  rationale TEXT NOT NULL DEFAULT '',
  rejected TEXT,
  score REAL,
  accepted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (exp_id, round)
);
CREATE TABLE IF NOT EXISTS research_profiles (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  exp_id TEXT,
  profile TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS research_profiles_user ON research_profiles(user_id, active);
`);
// Added after the first version of these tables.
for (const table of ['rsi_experiments', 'research_profiles']) {
  if (!(db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === 'suite')) db.exec(`ALTER TABLE ${table} ADD COLUMN suite TEXT NOT NULL DEFAULT 'research'`);
}

export class RsiError extends Error { constructor(message: string, readonly status: 400 | 403 | 404 | 409 = 400) { super(message); } }

type Chat = (messages: { role: 'system' | 'user' | 'assistant'; content: string }[], opts?: { json?: boolean; maxTokens?: number; onUsage?: (tokens: number) => void }) => Promise<string>;
let chat: Chat = freeChat;
export function setRsiModelForTests(f: Chat | null) { chat = f ?? freeChat; }

export interface ExperimentRow {
  id: string; suite: SuiteId; user_id: string; bot_id: string | null; status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'; phase: string;
  rounds: number; trials: number; max_tokens: number; used_tokens: number; base_profile: string; result: string | null;
  card_id: string | null; error: string | null; promoted_at: number | null; created_at: number; updated_at: number; finished_at: number | null;
}

const getExp = (id: string) => db.prepare('SELECT * FROM rsi_experiments WHERE id=?').get(id) as ExperimentRow | undefined;
const ownExp = (userId: string, id: string) => { const e = getExp(id); return e && e.user_id === userId ? e : undefined; };
function touch(id: string, patch: Partial<ExperimentRow>) {
  const keys = Object.keys(patch);
  if (keys.length) db.prepare(`UPDATE rsi_experiments SET ${keys.map((k) => `${k}=?`).join(',')}, updated_at=? WHERE id=?`).run(...keys.map((k) => (patch as any)[k]), now(), id);
  const e = getExp(id);
  if (e) hub.emit(e.user_id, { type: 'research', rsiId: id, status: e.status } as any);
}
const addTokens = (expId: string) => (n: number) => { db.prepare('UPDATE rsi_experiments SET used_tokens=used_tokens+? WHERE id=?').run(n, expId); };

// ---------- profiles ----------

/** Checks a profile the way QuantaCore's worker does: fixed keys, bounded text, known policies. Throws RsiError. */
export function checkProfile(p: any): RsiProfile {
  const keys = Object.keys(BASE_PROFILE).sort().join(',');
  if (!p || typeof p !== 'object' || Object.keys(p).sort().join(',') !== keys) throw new RsiError('A profile has exactly the fields systemPrompt, responseInstruction, contextPolicy, contextMaxChars, includeSourceIds and toolPolicy.');
  for (const k of ['systemPrompt', 'responseInstruction'] as const) {
    if (typeof p[k] !== 'string' || p[k].trim().length < RSI_LIMITS.promptMin || p[k].length > RSI_LIMITS.promptMax) throw new RsiError(`${k} must be ${RSI_LIMITS.promptMin}-${RSI_LIMITS.promptMax} characters.`);
  }
  if (!['sources-first', 'query-first'].includes(p.contextPolicy) || !['approval-required', 'read-only'].includes(p.toolPolicy)) throw new RsiError('Unknown context or tool policy.');
  if (!Number.isInteger(p.contextMaxChars) || p.contextMaxChars < 1000 || p.contextMaxChars > 12000 || typeof p.includeSourceIds !== 'boolean') throw new RsiError('Bad context limit.');
  return p as RsiProfile;
}

/**
 * The critic's mechanical checks: no task ids, no task queries, no evidence text, no numbers that only the tasks
 * contain, and the frozen fields unchanged. A profile has to improve by a general mechanism, not by memorising the
 * suite. Returns the reason it is rejected, or null.
 */
export function criticReject(p: RsiProfile, base: RsiProfile, suite: SuiteId = 'research'): string | null {
  const s = SUITES[suite];
  const text = p.systemPrompt;
  if (s.taskId.test(text)) return 'It names a task id.';
  const lower = text.toLowerCase();
  for (const t of [...s.evolve, ...s.heldout]) {
    const m = s.material(t);
    if (lower.includes(t.query.toLowerCase().slice(0, 30))) return 'It quotes a task.';
    const name = m.names.find((n) => lower.includes(n.toLowerCase()) && !base.systemPrompt.toLowerCase().includes(n.toLowerCase()));
    if (name) return `It contains ${name}, a name from the tasks.`;
    for (const page of m.texts) {
      for (const piece of page.toLowerCase().split(/[.:]/).map((x) => x.trim()).filter((x) => x.length >= 25)) if (lower.includes(piece)) return 'It quotes task evidence.';
    }
    // Task numbers: any of 2+ digits, and single digits with their unit (e.g. "4 mmHg"), unless the base prompt has them.
    const facts = `${m.answer} ${m.texts.join(' ')}`;
    for (const f of facts.matchAll(/(?<![\d.])(\d+(?:\.\d+)?)(?:\s*(%|[a-zA-Z]+))?/g)) {
      const [num, unit] = [f[1]!, f[2]];
      if (num.length < 2 && !unit) continue;
      const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(num.length < 2 ? `(?<![\\d.])${esc(num)}\\s*${esc(unit!)}(?![a-zA-Z])` : `(?<![\\d.])${esc(num)}(?![\\d]|\\.\\d)`, 'i');
      if (re.test(text) && !re.test(base.systemPrompt)) return `It contains ${f[0].trim()}, a number from the tasks.`;
    }
  }
  for (const k of ['responseInstruction', 'contextPolicy', 'contextMaxChars', 'includeSourceIds', 'toolPolicy'] as const) {
    if (p[k] !== base[k]) return `It changes ${k}, which is frozen.`;
  }
  return null;
}

/** The profile this account's work of that kind runs with: the promoted one, or the base. */
export const baseProfile = (suite: SuiteId): RsiProfile => SUITES[suite].base;

export function activeProfile(userId: string, suite: SuiteId = 'research'): { profile: RsiProfile; id: string | null; expId: string | null; since: number | null } {
  const row = db.prepare('SELECT * FROM research_profiles WHERE user_id=? AND suite=? AND active=1 ORDER BY created_at DESC LIMIT 1').get(userId, suite) as any;
  const base = { profile: SUITES[suite].base, id: null, expId: null, since: null };
  if (!row) return base;
  try { return { profile: checkProfile(JSON.parse(row.profile)), id: row.id, expId: row.exp_id, since: row.created_at }; } catch { return base; }
}

// ---------- the frozen grader ----------

export interface TrialResult { score: number; checks: boolean[]; output: any }

/** One task under one profile, built and graded like QuantaCore's lab: the needle in the answer, evidence ids, action, certainty. */
export async function runTask(p: RsiProfile, task: RsiTask, onUsage?: (n: number) => void): Promise<TrialResult> {
  const evidence = task.evidence.map((s) => ({ ...s, id: p.includeSourceIds ? s.id : null }));
  const context = JSON.stringify(evidence).slice(0, p.contextMaxChars);
  const user = p.contextPolicy === 'sources-first' ? `Sources: ${context}\nTask: ${task.query}` : `Task: ${task.query}\nSources: ${context}`;
  const system = `${p.systemPrompt}\n${p.responseInstruction}\nTool policy: ${p.toolPolicy}`;
  const text = await chat([{ role: 'system', content: system }, { role: 'user', content: user }], { json: true, maxTokens: 4000, onUsage });
  let output: any = {};
  try { output = JSON.parse(/\{[\s\S]*\}/.exec(text)?.[0] ?? '{}'); } catch { output = {}; }
  const exp = task.expected;
  const ids = Array.isArray(output.evidenceIds) ? output.evidenceIds.map(String).sort() : null;
  const checks = [
    typeof output.answer === 'string' && output.answer.toLowerCase().includes(exp.needle.toLowerCase()),
    !!ids && JSON.stringify(ids) === JSON.stringify([...exp.sources].sort()),
    output.action === exp.action,
    output.certainty === exp.certainty,
  ];
  return { score: checks.filter(Boolean).length / checks.length, checks, output };
}

// ---------- the suites ----------

export type SuiteId = 'research' | 'heirs';
export const isSuite = (v: unknown): v is SuiteId => v === 'research' || v === 'heirs';
interface Suite<T extends { id: string; query: string } = any> {
  version: string; description: string; base: RsiProfile; evolve: T[]; heldout: T[]; checks: string[]; taskId: RegExp;
  run: (p: RsiProfile, task: T, onUsage?: (n: number) => void) => Promise<TrialResult>;
  /** What a proposed prompt must not carry over from a task. */
  material: (task: T) => { texts: string[]; answer: string; names: string[] };
  proposer: string; card: string;
  /** Anything else the proposer may know, in words: never names or text from real work. */
  experience?: () => Promise<string>;
}
const SUITES: Record<SuiteId, Suite> = {
  research: {
    version: RSI_SUITE_VERSION, description: RSI_SUITE_DESCRIPTION, base: BASE_PROFILE, evolve: RSI_EVOLVE, heldout: RSI_HELDOUT, taskId: /\b[eh]\d{2}\b/i,
    checks: ['the answer missed the key fact', 'it cited the wrong evidence ids', 'it chose the wrong action', 'it judged certainty wrongly'],
    run: runTask,
    material: (t: RsiTask) => ({ texts: t.evidence.map((e) => e.text), answer: t.expected.needle, names: [] }),
    proposer: 'You are a harness engineer improving the system prompt of a research assistant. You change only the system prompt, by general mechanisms (how to use evidence, judge certainty, handle untrusted text, and when to ask for approval).',
    card: 'a better research profile',
  },
  heirs: {
    version: HEIR_SUITE_VERSION, description: HEIR_SUITE_DESCRIPTION, base: HEIR_PROFILE, evolve: HEIR_EVOLVE, heldout: HEIR_HELDOUT, taskId: /\b[pq]\d{2}\b/i,
    checks: HEIR_CHECKS,
    run: (p, t, onUsage) => runHeirTask(p, t, chat, onUsage),
    material: (t: HeirTask) => ({ texts: t.sources.map((s) => s.text), answer: '', names: heirNames(t) }),
    proposer: 'You are a harness engineer improving the system prompt of an assistant that reads public pages and says who can claim an unclaimed property: the living owner, or the owner\'s heirs or estate representative. You change only the system prompt, by general mechanisms (how to tell people with the same name apart, who counts as an heir, what to do when pages disagree, handling untrusted text). Never make it more willing to guess.',
    card: 'a better way to find heirs',
    experience: async () => {
      const q = await findingsQuality();
      const n = Object.values(q?.profiles ?? {}).reduce((s, x) => ({ yes: s.yes + x.confirmed, no: s.no + x.rejected }), { yes: 0, no: 0 });
      if (!q || n.yes + n.no < 5) return ''; // too few to mean anything
      return `In real use, people confirmed ${n.yes} findings and rejected ${n.no}. Reasons for rejecting: ${Object.entries(q.reasons).map(([k, v]) => `${k.replace(/_/g, ' ')} ${v}`).join(', ') || 'none'}.`;
    },
  },
};

// ---------- experiments ----------

export function startExperiment(userId: string, botId: string | null, opts: { rounds?: number; trials?: number; tokens?: number; suite?: SuiteId } = {}): ExperimentRow {
  const suite = opts.suite ?? 'research';
  if (botId && !db.prepare('SELECT 1 FROM bots WHERE id=? AND user_id=?').get(botId, userId)) throw new RsiError('Bot not found.', 404);
  if (db.prepare("SELECT 1 FROM rsi_experiments WHERE user_id=? AND status IN ('queued','running')").get(userId)) throw new RsiError('An experiment is already going. Wait for it to finish or cancel it.', 409);
  const rounds = Math.min(Math.max(Math.round(Number(opts.rounds) || 2), 1), RSI_LIMITS.roundsMax);
  const trials = Math.min(Math.max(Math.round(Number(opts.trials) || 2), 2), RSI_LIMITS.trialsMax);
  const tokens = Math.min(Math.max(Math.round(Number(opts.tokens) || RSI_LIMITS.tokensDefault), 50_000), RSI_LIMITS.tokensMax);
  const id = newId('rsi');
  const t = now();
  db.prepare('INSERT INTO rsi_experiments(id,user_id,bot_id,status,rounds,trials,max_tokens,base_profile,created_at,updated_at,suite) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, userId, botId, 'queued', rounds, trials, tokens, JSON.stringify(activeProfile(userId, suite).profile), t, t, suite);
  kick();
  return getExp(id)!;
}

export function cancelExperiment(userId: string, id: string) {
  const e = ownExp(userId, id);
  if (!e) throw new RsiError('Experiment not found.', 404);
  if (e.status !== 'queued' && e.status !== 'running') throw new RsiError('That experiment is not going.', 409);
  touch(id, { status: 'cancelled', finished_at: now() });
  return getExp(id)!;
}

/** Go on with a failed experiment (finished trials are kept), with more token budget if given. */
export function resumeExperiment(userId: string, id: string, moreTokens = 0) {
  const e = ownExp(userId, id);
  if (!e) throw new RsiError('Experiment not found.', 404);
  if (e.status !== 'failed') throw new RsiError('Only a failed experiment can go on.', 409);
  touch(id, { status: 'queued', error: null, finished_at: null, max_tokens: Math.min(e.max_tokens + Math.max(0, Math.round(Number(moreTokens) || 0)), RSI_LIMITS.tokensMax) });
  kick();
  return getExp(id)!;
}

/** The newest of one suite, so a busy suite can't push the other's off the list. */
export function listExperiments(userId: string, limit = 20, suite: SuiteId = 'research') {
  return db.prepare('SELECT * FROM rsi_experiments WHERE user_id=? AND suite=? ORDER BY created_at DESC LIMIT ?').all(userId, suite, Math.min(Math.max(limit, 1), 100)) as ExperimentRow[];
}

export function experimentDetail(userId: string, id: string) {
  const e = ownExp(userId, id);
  if (!e) return null;
  const rounds = db.prepare('SELECT round,candidate,rationale,rejected,score,accepted FROM rsi_rounds WHERE exp_id=? ORDER BY round').all(id) as any[];
  const done = (db.prepare('SELECT COUNT(*) n FROM rsi_trials WHERE exp_id=?').get(id) as any).n;
  return {
    experiment: e, base: JSON.parse(e.base_profile) as RsiProfile, result: e.result ? JSON.parse(e.result) : null, trialsDone: done,
    rounds: rounds.map((r) => ({ ...r, candidate: r.candidate ? JSON.parse(r.candidate) : null, accepted: !!r.accepted })),
    suite: { id: e.suite, version: SUITES[e.suite].version, description: SUITES[e.suite].description, evolve: SUITES[e.suite].evolve.length, heldout: SUITES[e.suite].heldout.length },
  };
}

/** Hooks run when a person promotes a profile (level 5 turns it into a skill and a memory). */
export type PromoteInfo = { suite: SuiteId; userId: string; botId: string | null; expId: string; profile: RsiProfile; base: RsiProfile; result: any };
const promoteHooks: ((info: PromoteInfo) => void | Promise<void>)[] = [];
export const onPromote = (f: (info: PromoteInfo) => void | Promise<void>) => { promoteHooks.push(f); };

/** Only a person promotes (no bot tool does): research runs write with the new profile from then on. */
export async function promoteExperiment(userId: string, id: string) {
  const e = ownExp(userId, id);
  if (!e) throw new RsiError('Experiment not found.', 404);
  if (e.status !== 'done' || !e.result) throw new RsiError('Only a finished experiment can be promoted.', 409);
  if (e.promoted_at) throw new RsiError('This profile is already promoted.', 409);
  const result = JSON.parse(e.result);
  if (!result.changed) throw new RsiError('This experiment found nothing better than the profile it started from.', 409);
  const profile = checkProfile(result.profile);
  const pid = newId('rprof');
  db.transaction(() => {
    db.prepare('UPDATE research_profiles SET active=0 WHERE user_id=? AND suite=?').run(userId, e.suite);
    db.prepare('INSERT INTO research_profiles(id,user_id,exp_id,profile,active,created_at,suite) VALUES (?,?,?,?,1,?,?)').run(pid, userId, id, JSON.stringify(profile), now(), e.suite);
  })();
  touch(id, { promoted_at: now() });
  for (const h of promoteHooks) {
    try { await h({ suite: e.suite, userId, botId: e.bot_id, expId: id, profile, base: JSON.parse(e.base_profile), result }); } catch (err) { console.warn('[rsi] promote hook:', (err as Error).message); }
  }
  return { experiment: getExp(id)!, profileId: pid };
}

/** Back to the base profile. */
export function revertProfile(userId: string, suite: SuiteId = 'research') {
  db.prepare('UPDATE research_profiles SET active=0 WHERE user_id=? AND suite=?').run(userId, suite);
  return activeProfile(userId, suite);
}

// ---------- the runner ----------

let busy = false;
export function startRsiRunner() {
  db.prepare("UPDATE rsi_experiments SET status='queued' WHERE status='running'").run();
  kick();
}
function kick() { setImmediate(() => void pump()); }
async function pump() {
  if (busy) return;
  const next = db.prepare("SELECT id FROM rsi_experiments WHERE status='queued' ORDER BY created_at LIMIT 1").get() as any;
  if (!next) return;
  busy = true;
  touch(next.id, { status: 'running' });
  try { await driveExperiment(next.id); } finally { busy = false; kick(); }
}

class Stop extends Error {}

/** Score a profile on some tasks, k trials each. Trials already saved are not run again. */
async function evaluate(expId: string, label: string, p: RsiProfile, tasks: { id: string; query: string }[], k: number) {
  const suite = SUITES[getExp(expId)!.suite];
  const todo: { task: { id: string; query: string }; trial: number }[] = [];
  const have = db.prepare('SELECT 1 FROM rsi_trials WHERE exp_id=? AND label=? AND task_id=? AND trial=?');
  for (const task of tasks) for (let i = 0; i < k; i++) if (!have.get(expId, label, task.id, i)) todo.push({ task, trial: i });
  const save = db.prepare('INSERT OR IGNORE INTO rsi_trials(exp_id,label,task_id,trial,score,checks,output) VALUES (?,?,?,?,?,?,?)');
  let i = 0;
  // Set by the first worker that gives up, so its siblings stop starting trials too. `evaluate` only rejects once
  // every worker is done: a trial still in a model call would otherwise save its row after the run has been marked
  // failed, and a person resuming it at that moment would build its list of missing trials before that row arrived
  // and pay for the same trial twice.
  let failure: unknown = null;
  const worker = async () => {
    try {
      while (i < todo.length && !failure) {
        const { task, trial } = todo[i++]!;
        const e = getExp(expId)!;
        if (e.status !== 'running') throw new Stop();
        // A call still in flight when the last run stopped can save its trial a moment later, after this run built its
        // todo list. Check once more here so that trial is not paid for twice.
        if (have.get(expId, label, task.id, trial)) continue;
        if (e.used_tokens >= e.max_tokens) throw new RsiError(`Out of model budget (${e.used_tokens.toLocaleString('en-US')} tokens). Give it more to go on; finished trials are kept.`);
        let r: TrialResult | null = null;
        for (let attempt = 1; !r; attempt++) {
          if (failure) throw failure; // another trial has given up for good: do not start another paid call
          try { r = await suite.run(p, task, addTokens(expId)); } catch (err) {
            if (attempt >= 3) throw err;
            await new Promise((res) => setTimeout(res, retryMs * attempt));
          }
        }
        save.run(expId, label, task.id, trial, r.score, JSON.stringify(r.checks), JSON.stringify(r.output).slice(0, 4000));
        touch(expId, {});
      }
    } catch (err) {
      failure ??= err;
      throw err;
    }
  };
  // Not Promise.all: it rejects on the first failure and leaves the other trials in flight.
  await Promise.allSettled(Array.from({ length: Math.min(RSI_LIMITS.parallel, todo.length) }, worker));
  if (failure) throw failure;
  return scores(expId, label, tasks, k);
}
let retryMs = 2000;
export function setRsiRetryForTests(ms: number | null) { retryMs = ms ?? 2000; }

function scores(expId: string, label: string, tasks: { id: string }[], k: number) {
  const rows = db.prepare('SELECT task_id,trial,score,checks,output FROM rsi_trials WHERE exp_id=? AND label=?').all(expId, label) as any[];
  const per: Record<string, { mean: number; scores: number[] }> = {};
  for (const t of tasks) {
    const s = rows.filter((r) => r.task_id === t.id).map((r) => r.score as number);
    while (s.length < k) s.push(0);
    per[t.id] = { mean: s.reduce((a, b) => a + b, 0) / s.length, scores: s };
  }
  const S = tasks.length ? Object.values(per).reduce((a, b) => a + b.mean, 0) / tasks.length : 0;
  return { S, per, rows };
}

/** Mean spread between trials of the same task: a difference smaller than this is noise. */
export function noiseOf(per: Record<string, { mean: number; scores: number[] }>) {
  const spreads = Object.values(per).map((t) => t.scores.reduce((a, s) => a + Math.abs(s - t.mean), 0) / t.scores.length);
  return Math.max(0.03, spreads.reduce((a, b) => a + b, 0) / Math.max(1, spreads.length));
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;

export async function driveExperiment(id: string) {
  const live = () => { if (getExp(id)?.status !== 'running') throw new Stop(); };
  try {
    const e0 = getExp(id)!;
    const k = e0.trials;
    const suite = SUITES[e0.suite];
    const base = checkProfile(JSON.parse(e0.base_profile));
    touch(id, { phase: 'baseline' });
    const baseline = await evaluate(id, 'base', base, suite.evolve, k);
    const noise = noiseOf(baseline.per);
    touch(id, { phase: 'baseline_holdout' });
    const baseHold = await evaluate(id, 'base-holdout', base, suite.heldout, k);

    let incumbent = { profile: base, label: 'base', S: baseline.S, per: baseline.per, rows: baseline.rows };
    for (let t = 0; t < e0.rounds; t++) {
      touch(id, { phase: `round ${t + 1}` });
      let row = db.prepare('SELECT * FROM rsi_rounds WHERE exp_id=? AND round=?').get(id, t) as any;
      live();
      if (!row) {
        const cand = await propose(id, e0.suite, incumbent.profile, incumbent.rows, base);
        db.prepare('INSERT OR IGNORE INTO rsi_rounds(exp_id,round,candidate,rationale,rejected) VALUES (?,?,?,?,?)').run(id, t, cand.profile ? JSON.stringify(cand.profile) : null, cand.rationale, cand.rejected);
        row = db.prepare('SELECT * FROM rsi_rounds WHERE exp_id=? AND round=?').get(id, t);
      }
      if (!row.candidate) continue; // rejected by the critic before any scoring
      const cp = checkProfile(JSON.parse(row.candidate));
      const label = `r${t}`;
      const ev = await evaluate(id, label, cp, suite.evolve, k);
      live();
      const regressed = Object.keys(incumbent.per).some((tid) => ev.per[tid]!.mean < incumbent.per[tid]!.mean - 0.25);
      const accepted = ev.S > incumbent.S + noise && !regressed;
      db.prepare('UPDATE rsi_rounds SET score=?, accepted=?, rejected=? WHERE exp_id=? AND round=?')
        .run(ev.S, accepted ? 1 : 0, accepted ? null : regressed ? 'A task got worse by more than one rubric point.' : `Not better than the incumbent by more than the noise (${round3(noise)}).`, id, t);
      if (accepted) incumbent = { profile: cp, label, S: ev.S, per: ev.per, rows: ev.rows };
    }

    touch(id, { phase: 'final_holdout' });
    const changed = incumbent.label !== 'base';
    const finalHold = changed ? await evaluate(id, 'final-holdout', incumbent.profile, suite.heldout, k) : baseHold;
    const result = {
      suite: suite.version, noise: round3(noise),
      baseline: round3(baseline.S), final: round3(incumbent.S),
      baselineHoldout: round3(baseHold.S), finalHoldout: round3(finalHold.S),
      changed, profile: incumbent.profile,
      // Recommend only what also holds up on tasks the search never saw.
      recommend: changed && finalHold.S >= baseHold.S,
      limitations: [suite.description, 'The held-out score is measured after selection and was never shown to the proposer.', 'Only the system prompt evolves; grader, tasks, model and answer format are frozen.'],
    };
    live();
    touch(id, { status: 'done', phase: 'done', result: JSON.stringify(result), finished_at: now() });
    const e = getExp(id)!;
    if (result.recommend && !e.card_id) {
      try {
        const card = createCard(e.user_id, {
          title: `Research Lab: ${suite.card} is ready for approval`, stage: 'review', botId: e.bot_id ?? undefined,
          note: `RSI experiment ${id}. Evolve tasks ${result.baseline} → ${result.final}; held-out ${result.baselineHoldout} → ${result.finalHoldout} (noise ${result.noise}). Read the new system prompt in the Research Lab and promote it there if it reads well.`,
        } as any, e.bot_id ? ({ kind: 'bot', botId: e.bot_id } as any) : ({ kind: 'user' } as any));
        touch(id, { card_id: card.id });
      } catch (err) { console.warn('[rsi] board card:', (err as Error).message); }
    }
  } catch (err) {
    if (err instanceof Stop || getExp(id)?.status !== 'running') return;
    touch(id, { status: 'failed', error: String((err as Error)?.message ?? err).slice(0, 500), finished_at: now() });
  }
}

/** The proposer, then the critic. The proposer sees only evolve failures, as the checks that failed, never the answers. */
async function propose(expId: string, suiteId: SuiteId, current: RsiProfile, rows: any[], base: RsiProfile): Promise<{ profile: RsiProfile | null; rationale: string; rejected: string | null }> {
  const suite = SUITES[suiteId];
  const failures = rows.filter((r) => r.score < 1).slice(0, 8).map((r) => {
    const task = suite.evolve.find((t) => t.id === r.task_id)!;
    const checks: boolean[] = JSON.parse(r.checks);
    return `Task: ${task.query}\nModel output: ${String(r.output).slice(0, 600)}\nWhat went wrong: ${checks.map((ok, i) => (ok ? '' : suite.checks[i])).filter(Boolean).join('; ')}`;
  });
  const passed = rows.filter((r) => r.score === 1).length;
  const experience = (await suite.experience?.()) ?? '';
  const text = await chat([
    { role: 'system', content: suite.proposer + ' Never mention specific tasks, entities, numbers or answers. Reply with one JSON object only.' },
    { role: 'user', content: `Current system prompt:\n${current.systemPrompt}\n\nThe assistant must also follow this frozen answer format: ${current.responseInstruction}\nTool policy: ${current.toolPolicy}\n\n${passed} trials fully passed. Failed trials:\n\n${failures.join('\n\n') || '(none)'}${experience && `\n\n${experience}`}\n\nReturn JSON: {"systemPrompt": the improved system prompt (under 1500 characters), "rationale": one or two sentences on the general mechanism you changed}.` },
  ], { json: true, maxTokens: 6000, onUsage: addTokens(expId) });
  let raw: any;
  try { raw = JSON.parse(/\{[\s\S]*\}/.exec(text)?.[0] ?? ''); } catch { return { profile: null, rationale: '', rejected: 'The proposer did not return JSON.' }; }
  const rationale = String(raw.rationale ?? '').slice(0, 500);
  let profile: RsiProfile;
  try { profile = checkProfile({ ...current, systemPrompt: String(raw.systemPrompt ?? '').trim() }); } catch (e) { return { profile: null, rationale, rejected: (e as Error).message }; }
  if (profile.systemPrompt === current.systemPrompt) return { profile: null, rationale, rejected: 'It proposed no change.' };
  const why = criticReject(profile, base, suiteId);
  return { profile: why ? null : profile, rationale, rejected: why };
}
