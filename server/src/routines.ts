import { Cron } from 'croner';
import { db, now } from './db.js';
import { appendRow, backupParts } from './store.js';
import type { Routine } from './types.js';
import { isEventSchedule, setEventRoutineEnabled } from './triggers.js';

const jobs = new Map<string, Cron>();
let enqueueFn: ((botId: string, t: any) => void) | null = null;

export function initRoutines(enqueue: (botId: string, t: any) => void) {
  enqueueFn = enqueue;
  const all = db.prepare("SELECT * FROM routines WHERE enabled=1 AND schedule NOT LIKE 'event:%'").all() as any[];
  for (const r of all) scheduleRoutine({ id: r.id, botId: r.bot_id, name: r.name, prompt: r.prompt, schedule: r.schedule, timezone: r.timezone } as Routine);
  console.log(`[routines] scheduled ${jobs.size}`);
}

export function scheduleRoutine(r: Pick<Routine, 'id' | 'botId' | 'name' | 'prompt' | 'schedule' | 'timezone'>) {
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
  db.prepare('UPDATE routines SET last_run_at=? WHERE id=?').run(now(), id);
  appendRow(r.bot_id, 'event', { type: 'event', event: 'routine-run', text: `Running routine: ${r.name}`, ref: id });
  if (r.action === 'github-backup') { void runBackupRoutine(r); return; }
  enqueueFn(r.bot_id, { type: 'routine', routineId: id, name: r.name, prompt: r.prompt });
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
  } catch (e: any) {
    appendRow(r.bot_id, 'notice', { type: 'notice', tone: 'warn', text: `GitHub backup did not run: ${String(e?.message ?? e).slice(0, 240)}` });
  }
}
