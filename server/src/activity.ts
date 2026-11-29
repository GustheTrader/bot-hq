import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { busyBotCount } from './agent/loop.js';
import { screensBusy } from './desk.js';
import { backupsRunning } from './github-backup.js';

/**
 * What this server is doing right now, written to a small file for scripts/auto-deploy.mjs: it restarts the server
 * only while nothing is working. A file rather than a route, so nothing new is reachable from outside.
 */

const dir = () => fileURLToPath(new URL('../../data/deploy', import.meta.url));

/** The commit this build was made from; the deploy script writes it beside the build. */
function revision(): string | null {
  try { return fs.readFileSync(new URL('./REVISION', import.meta.url), 'utf8').trim() || null; } catch { return null; }
}

export function writeActivity(rev = revision()) {
  fs.mkdirSync(dir(), { recursive: true });
  const file = path.join(dir(), 'activity.json');
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ at: Date.now(), pid: process.pid, rev, busy: busyBotCount() + backupsRunning() + screensBusy() }));
  fs.renameSync(`${file}.tmp`, file);
}

export function startActivityFile(everyMs = 3000) {
  const rev = revision();
  const tick = () => { try { writeActivity(rev); } catch (e: any) { console.warn('[deploy] could not write the activity file:', e?.message ?? e); } };
  tick();
  setInterval(tick, everyMs).unref();
}
