import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// @ts-ignore: a plain script, outside the server's TypeScript project
const D = await import('../../scripts/auto-deploy.mjs');

/** A real origin and checkout; building, restarting, health and the clock are stand-ins. */
function setup(opts: { buildFails?: boolean; startFails?: boolean; busy?: number[] } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-'));
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8' }).trim();
  const origin = path.join(tmp, 'origin');
  const root = path.join(tmp, 'checkout');
  fs.mkdirSync(origin);
  git(origin, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(origin, '.gitignore'), 'dist*/\ndata/\n');
  fs.writeFileSync(path.join(origin, 'app.txt'), 'one');
  git(origin, 'add', '.'); git(origin, 'commit', '-qm', 'one');
  git(tmp, 'clone', '-q', origin, root);
  const first = git(root, 'rev-parse', 'HEAD');
  for (const part of ['server', 'web']) { fs.mkdirSync(path.join(root, part, 'dist'), { recursive: true }); fs.writeFileSync(path.join(root, part, 'dist', 'v'), 'old'); }
  fs.writeFileSync(path.join(root, 'server', 'dist', 'REVISION'), first);
  const push = (file = 'app.txt', body = 'two') => { fs.writeFileSync(path.join(origin, file), body); git(origin, 'add', '.'); git(origin, 'commit', '-qm', body); return git(origin, 'rev-parse', 'HEAD'); };

  const seen = { installs: 0, restarts: [] as string[], busyAtRestart: -1 };
  const busy = [...(opts.busy ?? [])];
  let clock = 1_000_000;
  let up = true;
  let lastBusy = 0;
  const activity = path.join(root, 'data', 'deploy', 'activity.json');
  const running = () => fs.readFileSync(path.join(root, 'server', 'dist', 'v'), 'utf8');
  let rev = first;
  const report = () => { fs.mkdirSync(path.dirname(activity), { recursive: true }); lastBusy = busy.shift() ?? 0; fs.writeFileSync(activity, JSON.stringify({ at: clock, rev, busy: lastBusy })); };
  const real = D.makeSteps({ root });
  const s = {
    ...real, log: () => {}, now: () => clock,
    sleep: async (ms: number) => { clock += ms; if (up) report(); },
    install: async () => { seen.installs++; },
    build: async (part: string) => {
      if (opts.buildFails) throw new Error('tsc says no');
      fs.mkdirSync(path.join(root, part, 'dist.next'), { recursive: true });
      fs.writeFileSync(path.join(root, part, 'dist.next', 'v'), 'new');
    },
    restart: async () => {
      seen.restarts.push(running());
      if (seen.busyAtRestart < 0) seen.busyAtRestart = lastBusy;
      up = !(opts.startFails && running() === 'new');
      if (up) { rev = fs.readFileSync(path.join(root, 'server', 'dist', 'REVISION'), 'utf8').trim(); report(); }
    },
    healthy: async () => up,
  };
  report();
  const state = () => JSON.parse(fs.readFileSync(path.join(root, 'data', 'deploy', 'state.json'), 'utf8'));
  return { s, root, origin, push, git, seen, running, state, first };
}

test('does nothing while main has not moved', async () => {
  const t = setup();
  assert.equal(await D.tick(t.s), 'current');
  assert.deepEqual(t.seen.restarts, []);
});

test('deploys a new commit, installing only when packages changed', async () => {
  const t = setup();
  const next = t.push();
  assert.equal(await D.tick(t.s), 'deployed');
  assert.equal(t.running(), 'new');
  assert.equal(t.state().deployed, next);
  assert.equal(t.seen.installs, 0);
  t.push('package.json', '{}');
  assert.equal(await D.tick(t.s), 'deployed');
  assert.equal(t.seen.installs, 1);
});

test('waits until no bot is working before restarting', async () => {
  const t = setup({ busy: [2, 2, 1, 0, 1, 0, 0, 0] });
  t.push();
  assert.equal(await D.tick(t.s), 'deployed');
  assert.equal(t.seen.busyAtRestart, 0);
  assert.equal(t.seen.restarts.length, 1);
});

test('a build that fails leaves the running build alone and is not retried', async () => {
  const t = setup({ buildFails: true });
  t.push();
  assert.equal(await D.tick(t.s), 'build failed');
  assert.equal(t.running(), 'old');
  assert.deepEqual(t.seen.restarts, []);
  assert.equal(await D.tick(t.s), 'skipped');
});

test('a build that does not come up is rolled back', async () => {
  const t = setup({ startFails: true });
  t.push();
  assert.equal(await D.tick(t.s), 'rolled back');
  assert.equal(t.running(), 'old');
  assert.deepEqual(t.seen.restarts, ['new', 'old']);
  assert.match(t.state().detail, /previous build is running again/);
  assert.equal(await D.tick(t.s), 'skipped');
});

test('local commits and edited files are never overwritten', async () => {
  const t = setup();
  t.push();
  fs.writeFileSync(path.join(t.root, 'app.txt'), 'edited here');
  assert.equal(await D.tick(t.s), 'blocked');
  assert.equal(fs.readFileSync(path.join(t.root, 'app.txt'), 'utf8'), 'edited here');
  t.git(t.root, 'commit', '-qam', 'local work');
  assert.equal(await D.tick(t.s), 'blocked');
  assert.match(t.state().detail, /local work/);
  assert.deepEqual(t.seen.restarts, []);
});
