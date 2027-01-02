#!/usr/bin/env node
/**
 * Keeps the server on this computer on origin/main.
 *
 * Every few minutes: fetch, and when main has moved, pull (fast-forward only), build beside the running build, wait
 * until no bot is working, swap the builds, restart, and check health. A build or a start that fails puts the previous
 * build back and that commit is not tried again; the next commit on main is. It never resets, rebases or discards
 * anything: a checkout with local commits or edited files is left alone and reported.
 *
 * Building and restarting both take memory, and a build once froze this computer. With less than DEPLOY_MIN_FREE_MB
 * free (6144 unless set; 0 turns the check off) nothing is built or restarted: the deploy is held and tried again at
 * the next check. The restart is checked again on its own, since a build and the wait for idle bots come before it.
 *
 *   node scripts/auto-deploy.mjs          run forever (the Zo process service)
 *   node scripts/auto-deploy.mjs --once   one check, then exit
 *
 * Settings (environment): DEPLOY_ROOT, DEPLOY_SERVICE, DEPLOY_SUPERVISOR_CONF, DEPLOY_HEALTH_URL, DEPLOY_INTERVAL_S,
 * DEPLOY_MIN_FREE_MB, DATA_DIR (the server's data folder, see docs/PROFILE.md).
 * State and the last result: deploy/state.json in DATA_DIR, or data/deploy/state.json in the checkout when it is unset.
 * The server writes deploy/activity.json in the same folder.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PARTS = ['server', 'web'];
/** An activity file older than this says nothing about what the server is doing now. */
const FRESH_MS = 15_000;
/** Free memory a deploy needs, in MB. Builds froze this computer with about 5,000 free. */
const MIN_FREE_MB = 6144;
/** How long a finished build waits for memory before the deploy starts over at the next check. */
const MEMORY_WAIT_MS = 30 * 60_000;

/** DEPLOY_MIN_FREE_MB as a number; anything that is not one keeps the check on at the usual limit. */
export function minFreeMb(value = process.env.DEPLOY_MIN_FREE_MB) {
  const n = value === undefined || value.trim() === '' ? NaN : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : MIN_FREE_MB;
}

/**
 * Where the state and the server's activity file live: $DATA_DIR/deploy, or data/deploy in the checkout. DATA_DIR
 * must be absolute: the server resolves a relative one from its own working directory, which this script cannot
 * know, so the two would end up writing different folders.
 */
export function deployStateDir(root, dataDir = process.env.DATA_DIR) {
  if (!dataDir) return path.join(root, 'data', 'deploy');
  if (!path.isAbsolute(dataDir)) throw new Error(`DATA_DIR must be an absolute path for auto-deploy, not "${dataDir}"`);
  return path.join(dataDir, 'deploy');
}

export function makeSteps({
  root = process.env.DEPLOY_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  service = process.env.DEPLOY_SERVICE || 'bot-hq',
  conf = process.env.DEPLOY_SUPERVISOR_CONF || '/etc/zo/supervisord-user.conf',
  health = process.env.DEPLOY_HEALTH_URL || 'http://127.0.0.1:8797/api/health',
  stateDir = deployStateDir(root),
  needMb = minFreeMb(),
} = {}) {
  const run = (cmd, args, timeout = 600_000) => new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd: root, timeout, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args.join(' ')} failed: ${(stderr || stdout || err.message).trim().slice(-1500)}`));
      else resolve(stdout.trim());
    });
  });
  return {
    root,
    stateDir,
    run,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    needMb,
    // On Linux this is MemAvailable: what programs can still take, counting file cache the system would give back.
    freeMb: () => Math.round(os.freemem() / 1024 / 1024),
    log: (msg) => console.log(`${new Date().toISOString()} ${msg}`),
    install: async () => {
      try {
        await run('npm', ['install', '--no-audit', '--no-fund']);
      } finally {
        // npm on this computer rewrites the lock file; the checkout has to stay clean for the next pull.
        await run('git', ['checkout', '--', 'package-lock.json']);
      }
    },
    build: (part) => run('npm', ['run', 'build', '-w', part, '--', '--outDir', 'dist.next']),
    restart: () => run('supervisorctl', ['-c', conf, 'restart', service], 120_000),
    healthy: async () => { try { return (await fetch(health, { signal: AbortSignal.timeout(5000) })).ok; } catch { return false; } },
  };
}

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const dirOf = (s, part, name) => path.join(s.root, part, name);
const remove = (p) => fs.rmSync(p, { recursive: true, force: true });

/** Put the new builds where the running ones are, keeping the old ones as dist.prev. */
function swapIn(s) {
  for (const part of PARTS) {
    if (fs.existsSync(dirOf(s, part, 'dist'))) fs.renameSync(dirOf(s, part, 'dist'), dirOf(s, part, 'dist.prev'));
    fs.renameSync(dirOf(s, part, 'dist.next'), dirOf(s, part, 'dist'));
  }
}

function swapBack(s) {
  for (const part of PARTS) {
    if (!fs.existsSync(dirOf(s, part, 'dist.prev'))) continue;
    remove(dirOf(s, part, 'dist'));
    fs.renameSync(dirOf(s, part, 'dist.prev'), dirOf(s, part, 'dist'));
  }
}

/**
 * Wait until three readings in a row, a little apart, show nothing working. A server that is not answering has nothing
 * to interrupt. One that answers but says nothing about its work is never restarted.
 */
async function waitForIdle(s, activityFile, target) {
  let quiet = 0;
  let since = s.now();
  let lastFetch = s.now();
  for (;;) {
    const a = readJson(activityFile);
    const fresh = a && s.now() - a.at < FRESH_MS;
    const idle = fresh ? a.busy === 0 : !(await s.healthy());
    quiet = idle ? quiet + 1 : 0;
    if (quiet >= 3) return true;
    if (s.now() - lastFetch > 180_000) {
      lastFetch = s.now();
      await s.run('git', ['fetch', '--quiet', 'origin', 'main']);
      if ((await s.run('git', ['rev-parse', 'origin/main'])) !== target) return false;
    }
    if (s.now() - since > 3_600_000) { since = s.now(); s.log(fresh ? `still waiting: ${a.busy} job(s) working` : 'still waiting: the server does not say what it is doing (restart it once by hand)'); }
    await s.sleep(5000);
  }
}

/** What is wrong with the free memory, or null when there is enough for a deploy. */
function shortOfMemory(s) {
  if (!s.needMb) return null;
  const free = s.freeMb();
  return free >= s.needMb ? null : { free, text: `${free} MB of memory is free and a deploy needs ${s.needMb} MB` };
}

/**
 * Wait until no bot is working and there is memory for the restart, both at the same moment. 'superseded' when main
 * moved on, 'held' when memory stayed short for half an hour.
 */
async function waitForRoom(s, activityFile, target, onHeld) {
  const until = s.now() + MEMORY_WAIT_MS;
  for (;;) {
    if (!(await waitForIdle(s, activityFile, target))) return 'superseded';
    const short = shortOfMemory(s);
    if (!short) return 'ready';
    onHeld(short.text);
    if (s.now() > until) return 'held';
    await s.sleep(30_000);
  }
}

/** Is the new build up: healthy, writing its activity file as this commit, and still so a little later? */
async function cameUp(s, activityFile, target) {
  const up = async () => (await s.healthy()) && readJson(activityFile)?.rev === target;
  const until = s.now() + 120_000;
  while (!(await up())) {
    if (s.now() > until) return false;
    await s.sleep(3000);
  }
  await s.sleep(20_000);
  return up();
}

/** One check. Returns what happened; never throws for a problem with a commit. */
export async function tick(s) {
  const stateDir = s.stateDir ?? path.join(s.root, 'data', 'deploy');
  const stateFile = path.join(stateDir, 'state.json');
  const activityFile = path.join(stateDir, 'activity.json');
  fs.mkdirSync(stateDir, { recursive: true });
  const state = readJson(stateFile) ?? {};
  const save = (result, detail, more = {}) => {
    // The free figure moves at every check; that alone is not news.
    const same = state.result === result && (state.detail === detail || result === 'held');
    Object.assign(state, more, { result, detail, at: new Date(s.now()).toISOString() });
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
    if (!same) s.log(`${result}: ${detail}`);
    return result;
  };

  await s.run('git', ['fetch', '--quiet', 'origin', 'main']);
  const target = await s.run('git', ['rev-parse', 'origin/main']);
  let deployed = state.deployed;
  try { deployed ||= fs.readFileSync(path.join(s.root, 'server', 'dist', 'REVISION'), 'utf8').trim(); } catch { /* built by hand */ }
  if (target === deployed) return 'current';
  if (target === state.failed) return 'skipped';

  const branch = await s.run('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== 'main') return save('blocked', `the checkout is on ${branch}, not main`);
  if (await s.run('git', ['status', '--porcelain', '--untracked-files=no'])) return save('blocked', 'the checkout has edited files');
  const local = await s.run('git', ['log', '--oneline', 'origin/main..HEAD']);
  if (local) return save('blocked', `the checkout has commits that are not on origin/main:\n${local}`);

  const short = shortOfMemory(s);
  if (short) return save('held', `${target.slice(0, 7)} is waiting: ${short.text}`);

  s.log(`deploying ${target.slice(0, 7)}`);
  await s.run('git', ['merge', '--ff-only', '--quiet', 'origin/main']);
  try {
    // Without a known starting point, install to be safe.
    const changed = deployed ? await s.run('git', ['diff', '--name-only', deployed, target]) : 'package.json';
    if (/(^|\/)package(-lock)?\.json$/m.test(changed)) await s.install();
    for (const part of PARTS) { remove(dirOf(s, part, 'dist.next')); await s.build(part); }
    fs.writeFileSync(path.join(s.root, 'server', 'dist.next', 'REVISION'), `${target}\n`);
  } catch (e) {
    for (const part of PARTS) remove(dirOf(s, part, 'dist.next'));
    return save('build failed', `${target.slice(0, 7)}: ${e.message}`, { failed: target });
  }

  s.log('built; waiting until no bot is working');
  const room = await waitForRoom(s, activityFile, target, (text) => save('held', `${target.slice(0, 7)} is built and waiting to restart: ${text}`));
  if (room !== 'ready') {
    for (const part of PARTS) remove(dirOf(s, part, 'dist.next'));
    return room === 'held' ? 'held' : save('superseded', `main moved on while waiting to deploy ${target.slice(0, 7)}`);
  }

  // Cleared first, so that after a swap that stops halfway, every dist.prev is one it just moved.
  for (const part of PARTS) remove(dirOf(s, part, 'dist.prev'));
  let problem = '';
  try {
    swapIn(s);
    await s.restart();
    if (!(await cameUp(s, activityFile, target))) problem = 'it did not come up healthy';
  } catch (e) { problem = e.message; }
  if (!problem) return save('deployed', target.slice(0, 7), { deployed: target, failed: null });

  swapBack(s);
  try { await s.restart(); } catch (e) { problem += `; restarting the previous build also failed: ${e.message}`; }
  const back = (await s.healthy()) ? 'the previous build is running again' : 'THE SERVER IS NOT ANSWERING';
  return save('rolled back', `${target.slice(0, 7)}: ${problem}; ${back}`, { failed: target });
}

async function main() {
  const s = makeSteps();
  const once = process.argv.includes('--once');
  const self = fileURLToPath(import.meta.url);
  const mine = fs.readFileSync(self, 'utf8');
  const every = Math.max(30, Number(process.env.DEPLOY_INTERVAL_S) || 180) * 1000;
  for (;;) {
    try { await tick(s); } catch (e) { s.log(`check failed: ${e.message}`); }
    if (once) return;
    // A deploy can change this script. Exit so the service starts the new one.
    if (fs.readFileSync(self, 'utf8') !== mine) { s.log('this script changed; restarting it'); return; }
    await s.sleep(every);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) await main();
