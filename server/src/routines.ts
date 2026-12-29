import { Cron } from 'croner';
import { db, now } from './db.js';
import { hub } from './lib/hub.js';
import { isStopping } from './lib/stopping.js';
import { onTurnEnd, type TurnEnd } from './agent/loop.js';
import { appendRow, backupParts, emitBot, MAX_ROUTINE_FAILURES, ROUTINE_FAILING_MS } from './store.js';
import type { Routine } from './types.js';
import { isEventSchedule, setEventRoutineEnabled } from './triggers.js';

const jobs = new Map<string, Cron>();
let enqueueFn: ((botId: string, t: any) => void) | null = null;

export function initRoutines(enqueue: (botId: string, t: any) => void) {
  enqueueFn = enqueue;
  onTurnEnd(noteRoutineTurn);
  // Paused itself, yet switched on: resumed by a server from before failures were counted. Resuming starts it afresh.
  db.prepare('UPDATE routines SET failure_count=0 WHERE enabled=1 AND failing_since IS NULL AND failure_count>0').run();
  const all = db.prepare("SELECT * FROM routines WHERE enabled=1 AND schedule NOT LIKE 'event:%'").all() as any[];
  for (const r of all) startTimer({ id: r.id, botId: r.bot_id, name: r.name, prompt: r.prompt, schedule: r.schedule, timezone: r.timezone } as Routine);
  console.log(`[routines] scheduled ${jobs.size}`);
}

type Schedulable = Pick<Routine, 'id' | 'botId' | 'name' | 'prompt' | 'schedule' | 'timezone'>;

/** A routine was created, resumed or edited: its times count from now on. */
export function scheduleRoutine(r: Schedulable) {
  db.prepare('UPDATE routines SET due_since=? WHERE id=?').run(now(), r.id);
  startTimer(r);
}

function startTimer(r: Schedulable) {
  if (isEventSchedule(r.schedule)) { void setEventRoutineEnabled(r.id, true); return; }
  unscheduleRoutine(r.id);
  try {
    const job = new Cron(r.schedule, { timezone: r.timezone || 'UTC', protect: true }, () => runRoutine(r.id));
    jobs.set(r.id, job);
  } catch (e) {
    console.warn('[routines] bad schedule', r.id, r.schedule, (e as Error).message);
  }
}

export function unscheduleRoutine(id: string) {
  const row = db.prepare('SELECT schedule FROM routines WHERE id=?').get(id) as any;
  if (row && isEventSchedule(row.schedule)) void setEventRoutineEnabled(id, false);
  jobs.get(id)?.stop();
  jobs.delete(id);
}

export function runRoutine(id: string) {
  const r = db.prepare('SELECT * FROM routines WHERE id=?').get(id) as any;
  if (!r || !enqueueFn) return;
  db.prepare('UPDATE routines SET last_run_at=?, last_status=NULL, last_error=NULL WHERE id=?').run(now(), id);
  appendRow(r.bot_id, 'event', { type: 'event', event: 'routine-run', text: `Running routine: ${r.name}`, ref: id });
  if (r.action === 'github-backup') { void runBackupRoutine(r); return; }
  enqueueFn(r.bot_id, { type: 'routine', routineId: id, name: r.name, prompt: r.prompt });
}

/** A routine's turn ended (scheduled and event routines alike). */
function noteRoutineTurn(e: TurnEnd) {
  if (e.trigger.type !== 'routine') return;
  const r = db.prepare('SELECT bot_id FROM routines WHERE id=?').get(e.trigger.routineId) as { bot_id: string } | undefined;
  // Handed to another bot while it waited: how that bot does says nothing about the routine on its own bot.
  if (!r || r.bot_id !== e.botId) return;
  // A run that ended by asking the user something did its work.
  const status = e.outcome === 'failed' || e.outcome === 'stopped' ? e.outcome : e.outcome === 'removed' ? 'skipped' : 'ok';
  recordRun(e.trigger.routineId, status, e.error);
}

/**
 * Records how a run ended. A success clears the count of failures in a row; MAX_ROUTINE_FAILURES of them over at least
 * ROUTINE_FAILING_MS pause the routine and tell the user once. A run that was stopped, or never started, changes nothing but the last result.
 */
export function recordRun(id: string, status: NonNullable<Routine['lastStatus']>, error?: string) {
  // The server going down took the run with it: not the routine's failure.
  if (status === 'failed' && isStopping()) return;
  const reason = status === 'failed' ? (error ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) || 'something went wrong' : null;
  // Failures of a paused routine (run by hand, or already queued when it paused) are shown but not counted.
  db.prepare(`UPDATE routines SET last_status=@status, last_error=@reason,
    failure_count = CASE WHEN @status='ok' THEN 0 WHEN @status='failed' AND enabled=1 THEN failure_count + 1 ELSE failure_count END,
    failing_since = CASE WHEN @status='ok' THEN NULL WHEN @status='failed' AND enabled=1 THEN COALESCE(failing_since, @at) ELSE failing_since END WHERE id=@id`)
    .run({ id, status, reason, at: now() });
  const r = db.prepare('SELECT r.*, b.user_id FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=?').get(id) as any;
  if (!r) return;
  if (status === 'failed' && r.enabled && r.failure_count >= MAX_ROUTINE_FAILURES && now() - r.failing_since >= ROUTINE_FAILING_MS) {
    db.prepare('UPDATE routines SET enabled=0, failing_since=NULL WHERE id=?').run(id);
    unscheduleRoutine(id);
    db.prepare('UPDATE bots SET unread = unread + 1 WHERE id=?').run(r.bot_id);
    appendRow(r.bot_id, 'notice', {
      type: 'notice', tone: 'warn',
      text: `Paused the routine “${r.name}” because its last ${r.failure_count} runs failed. The latest reason: ${reason}. Once that is sorted out, switch it back on under Bot settings → Routines, or ask me to resume it.`,
    });
    emitBot(r.bot_id);
  }
  hub.emit(r.user_id, { type: 'routines', botId: r.bot_id });
}

/** A paused routine was switched back on, by the user or by its bot: failures are counted afresh. */
export function clearFailures(id: string) {
  db.prepare('UPDATE routines SET failure_count=0, failing_since=NULL WHERE id=?').run(id);
}

/** A backup routine: Bot HQ pushes the bot to the account's GitHub backup repo itself (no model turn, no tokens). */
async function runBackupRoutine(r: any) {
  const owner = (db.prepare('SELECT user_id FROM bots WHERE id=?').get(r.bot_id) as { user_id?: string } | undefined)?.user_id;
  if (!owner) return;
  try {
    const { runBackup } = await import('./github-backup.js');
    const last = await runBackup(owner, { botId: r.bot_id, include: backupParts(r.prompt) });
    const text = last.status === 'unchanged' ? 'GitHub backup: nothing changed since the last one.' : `Backed up to GitHub${last.commit ? ` (${last.commit})` : ''}: ${last.files} file${last.files === 1 ? '' : 's'}.`;
    appendRow(r.bot_id, 'event', { type: 'event', event: 'routine-run', text, ref: r.id });
    recordRun(r.id, 'ok');
  } catch (e: any) {
    const error = String(e?.message ?? e);
    appendRow(r.bot_id, 'notice', { type: 'notice', tone: 'warn', text: `GitHub backup did not run: ${error.slice(0, 240)}` });
    // Another backup of the account was under way: this one never started.
    recordRun(r.id, /already running/.test(error) ? 'skipped' : 'failed', error);
  }
}
