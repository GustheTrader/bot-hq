import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, now } from './db.js';
import { env } from './env.js';
import { hub } from './lib/hub.js';
import { newId } from './lib/ids.js';

/**
 * The gate every job goes through: each message, routine, hand-off or Grok job a bot works on (a `turn`, from
 * enqueue() in agent/loop.ts) and each long job of the Hermes + Pi worker (`durable`, pi-durable.ts). One table holds
 * them all, so one page (Bot Central → Jobs) shows, pauses and stops any of them.
 *
 * A paused job that has not begun is taken out of its bot's queue and put back when it is resumed, so the bot's other
 * work goes on. One that is running holds before its next step: the tool endpoint (mcp.ts), the Hermes hook
 * (gate-hook.ts), a harness's permission request and the worker each ask here first. What a step may do is decided by
 * job-rules.ts; the questions for the owner are approvals (agent/loop.ts).
 */

db.exec(`
CREATE TABLE IF NOT EXISTS gate_jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  title TEXT NOT NULL,
  ref TEXT,
  status TEXT NOT NULL,
  paused_at INTEGER,
  trusted INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  held_trigger TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS gate_jobs_user ON gate_jobs(user_id, status, created_at);
CREATE INDEX IF NOT EXISTS gate_jobs_ref ON gate_jobs(ref) WHERE ref IS NOT NULL;
`);

export type GateKind = 'turn' | 'durable';
export type GateSource = 'user' | 'grok' | 'routine' | 'bot' | 'system' | 'durable';
export type GateEnd = 'done' | 'failed' | 'stopped';
export type GateStatus = 'waiting' | 'running' | GateEnd;
export interface GateJob {
  id: string; botId: string; kind: GateKind; source: GateSource; title: string; status: GateStatus;
  paused: boolean; reason: string | null; createdAt: number; startedAt: number | null; finishedAt: number | null;
}
export interface GateRow {
  id: string; user_id: string; bot_id: string; kind: GateKind; source: GateSource; title: string; ref: string | null; status: GateStatus;
  paused_at: number | null; trusted: number; reason: string | null; held_trigger: string | null; created_at: number; started_at: number | null; finished_at: number | null;
}

/** Finished jobs stay listed this long. */
const KEEP_MS = 14 * 86_400_000;
const RECENT = 40;
const OPEN = "status IN ('waiting','running')";

/** Something the person can act on; the message is shown to them. */
export class GateError extends Error { constructor(message: string, readonly status: 404 | 409) { super(message); } }

export const gateRow = (id: string) => db.prepare('SELECT * FROM gate_jobs WHERE id=?').get(id) as GateRow | undefined;
const toJob = (r: GateRow): GateJob => ({
  id: r.id, botId: r.bot_id, kind: r.kind, source: r.source, title: r.title, status: r.status,
  paused: r.paused_at !== null, reason: r.reason, createdAt: r.created_at, startedAt: r.started_at, finishedAt: r.finished_at,
});
const changed = (r: { user_id: string } | undefined) => { if (r) hub.emit(r.user_id, { type: 'jobs' }); };

// ---------- how a kind of job is paused and stopped ----------

export interface Controls {
  /** The job was paused: take it out of its queue if it has not begun. */
  pause(job: GateRow): void;
  resume(job: GateRow): void;
  stop(job: GateRow): void | Promise<void>;
}
const controls = new Map<GateKind, Controls>();
export const setControls = (kind: GateKind, c: Controls) => { controls.set(kind, c); };

const closeListeners = new Set<(jobId: string, end: GateEnd) => void>();
/** Called when a job has ended. */
export const onGateClose = (fn: (jobId: string, end: GateEnd) => void) => { closeListeners.add(fn); };

// ---------- a job's life ----------

/** Puts a job in the book; a Grok job or durable job that is there already keeps its entry. */
export function openJob(j: { id?: string; userId: string; botId: string; kind: GateKind; source: GateSource; title: string; ref?: string; status?: 'waiting' | 'running' }): string {
  if (j.ref) {
    const have = db.prepare(`SELECT id FROM gate_jobs WHERE ref=? AND ${OPEN}`).get(j.ref) as { id: string } | undefined;
    if (have) return have.id;
  }
  const id = j.id ?? newId('job');
  const status = j.status ?? 'waiting';
  db.prepare('INSERT OR IGNORE INTO gate_jobs(id,user_id,bot_id,kind,source,title,ref,status,created_at,started_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id, j.userId, j.botId, j.kind, j.source, j.title.replace(/\s+/g, ' ').trim().slice(0, 160) || 'Job', j.ref ?? null, status, now(), status === 'running' ? now() : null);
  hub.emit(j.userId, { type: 'jobs' });
  return id;
}

/** The turn each bot is on. */
const running = new Map<string, string>();
export const runningJob = (botId: string) => running.get(botId) ?? null;

export function beginTurn(botId: string, id: string) {
  running.set(botId, id);
  db.prepare("UPDATE gate_jobs SET status='running', started_at=? WHERE id=?").run(now(), id);
  changed(gateRow(id));
}

/** A turn that did not run after all, and will be tried again (a Grok job behind a question). */
export function backToWaiting(botId: string, id: string) {
  if (running.get(botId) === id) running.delete(botId);
  db.prepare("UPDATE gate_jobs SET status='waiting', started_at=NULL WHERE id=?").run(id);
  changed(gateRow(id));
}

export function closeJob(id: string, end: GateEnd, reason: string | null = null) {
  const r = db.prepare(`UPDATE gate_jobs SET status=?, reason=?, finished_at=?, paused_at=NULL, held_trigger=NULL WHERE id=? AND ${OPEN}`).run(end, reason?.slice(0, 500) ?? null, now(), id);
  const row = gateRow(id);
  if (row && running.get(row.bot_id) === id) running.delete(row.bot_id);
  if (!r.changes) return;
  wake(id);
  for (const fn of closeListeners) { try { fn(id, end); } catch (e) { console.warn('[gate] close listener failed', e); } }
  changed(row);
}

/**
 * After a restart: turns that were running or queued are gone with the process, held ones wait to be resumed, Grok
 * jobs still queued are sent again by grok-jobs.ts, and durable jobs go on by themselves.
 */
export function recoverGate() {
  db.prepare(`UPDATE gate_jobs SET status='stopped', reason='Bot HQ restarted', finished_at=?, paused_at=NULL WHERE kind='turn' AND ${OPEN} AND held_trigger IS NULL
    AND NOT (ref IS NOT NULL AND EXISTS (SELECT 1 FROM grok_jobs g WHERE g.id=gate_jobs.ref AND g.status='queued'))`).run(now());
  db.prepare("UPDATE gate_jobs SET status='waiting', started_at=NULL WHERE kind='turn' AND status='running'").run();
  db.prepare('DELETE FROM gate_jobs WHERE finished_at < ?').run(now() - KEEP_MS);
}

// ---------- pause, resume, stop ----------

const own = (userId: string, id: string): GateRow => {
  const r = gateRow(id);
  if (!r || r.user_id !== userId) throw new GateError('There is no such job.', 404);
  if (r.finished_at !== null) throw new GateError('That job has already ended.', 409);
  return r;
};

export function pauseJob(userId: string, id: string): GateJob {
  const r = own(userId, id);
  if (r.paused_at === null) {
    db.prepare('UPDATE gate_jobs SET paused_at=? WHERE id=?').run(now(), id);
    controls.get(r.kind)?.pause(gateRow(id)!);
    changed(r);
  }
  return toJob(gateRow(id)!);
}

export function resumeJob(userId: string, id: string): GateJob {
  const r = own(userId, id);
  if (r.paused_at !== null) {
    db.prepare('UPDATE gate_jobs SET paused_at=NULL WHERE id=?').run(id);
    wake(id);
    controls.get(r.kind)?.resume(r);
    changed(r);
  }
  return toJob(gateRow(id)!);
}

export async function stopGateJob(userId: string, id: string): Promise<GateJob> {
  const r = own(userId, id);
  const c = controls.get(r.kind);
  if (!c) throw new GateError('This server cannot stop that job.', 409);
  await c.stop(r);
  changed(r);
  return toJob(gateRow(id)!);
}

/** Keeps what a held turn was asked, so it can go on after a restart too. */
export const holdTrigger = (id: string, trigger: object | null) => { db.prepare('UPDATE gate_jobs SET held_trigger=? WHERE id=?').run(trigger && JSON.stringify(trigger), id); };

/** Whether this Grok job is held here; its sweeps leave it alone then. */
export const heldRef = (ref: string) => !!db.prepare(`SELECT 1 FROM gate_jobs WHERE ref=? AND paused_at IS NOT NULL AND ${OPEN}`).get(ref);

/** The owner allowed everything the rules ask about, for the rest of this job. */
export const trustJob = (id: string) => { db.prepare(`UPDATE gate_jobs SET trusted=1 WHERE id=? AND ${OPEN}`).run(id); };

// ---------- a step of a running job ----------

const sleepers = new Map<string, Set<() => void>>();
function wake(id: string) { for (const fn of [...(sleepers.get(id) ?? [])]) fn(); }

/** Waits while the bot's running job is paused. 'paused' when it still is after `ms`. */
export async function holdStep(botId: string, ms: number): Promise<'go' | 'paused' | 'stopped'> {
  const id = running.get(botId);
  if (!id) return 'go'; // not work Bot HQ gave it
  const until = Date.now() + ms;
  for (;;) {
    const r = gateRow(id);
    if (!r || r.finished_at !== null) return 'stopped';
    if (r.paused_at === null) return 'go';
    const left = until - Date.now();
    if (left <= 0) return 'paused';
    await new Promise<void>((ok) => {
      const set = sleepers.get(id) ?? new Set();
      sleepers.set(id, set);
      const done = () => { clearTimeout(t); set.delete(done); if (!set.size) sleepers.delete(id); ok(); };
      const t = setTimeout(done, left);
      set.add(done);
    });
  }
}

/** What a tool call answers when its job was paused or stopped under it. */
export const HELD = {
  paused: 'The owner has paused this job, so this was not done. Do not try it another way: say where you got to and end your turn.',
  stopped: 'The owner has stopped this job, so this was not done. End your turn.',
} as const;

/** Longest a tool call waits for a paused job; under the engines' 30 minute tool timeout. */
const TOOL_WAIT_MS = 25 * 60_000;
/** For the tool endpoint: null to go on, or what to answer instead. */
export async function heldAnswer(botId: string): Promise<string | null> {
  const r = await holdStep(botId, TOOL_WAIT_MS);
  return r === 'go' ? null : HELD[r];
}

/** Bot HQ's own files, which jobs are kept away from (job-rules.ts). */
export function ownFiles(): string[] {
  const data = path.resolve(env.dbPath);
  return [data, path.join(path.dirname(data), 'pi-durable.db'), fileURLToPath(new URL('../../.env', import.meta.url)), fileURLToPath(new URL('../.env', import.meta.url)), path.join(env.hermesHome, '.env'), path.join(env.hermesHome, 'auth.json')];
}

// ---------- the page ----------

/** Every open job, oldest first, and the ones that ended lately, newest first. */
export function listGate(userId: string): { open: GateJob[]; recent: GateJob[] } {
  // A held Grok job can be called off from Grok's side meanwhile.
  for (const r of db.prepare(`SELECT j.id FROM gate_jobs j JOIN grok_jobs g ON g.id=j.ref WHERE j.user_id=? AND j.status='waiting' AND j.paused_at IS NOT NULL AND g.status<>'queued'`).all(userId) as { id: string }[]) closeJob(r.id, 'stopped', 'Called off by Grok Bot');
  const open = db.prepare(`SELECT * FROM gate_jobs WHERE user_id=? AND ${OPEN} ORDER BY status='waiting', created_at, rowid`).all(userId) as GateRow[];
  const recent = db.prepare('SELECT * FROM gate_jobs WHERE user_id=? AND finished_at IS NOT NULL ORDER BY finished_at DESC, rowid DESC LIMIT ?').all(userId, RECENT) as GateRow[];
  return { open: open.map(toJob), recent: recent.map(toJob) };
}
