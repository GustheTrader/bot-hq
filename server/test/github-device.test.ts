import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const D = await import('../src/github-device.js');

/** A stand-in for the gh process: we write its output and decide how it exits. */
function fakeGh() {
  const proc = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough; kill: () => void };
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  proc.kill = () => proc.emit('exit', 1);
  const calls: { cmd: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const spawn = (cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => { calls.push({ cmd, args, env: opts.env }); return proc as any; };
  return { proc, spawn, calls };
}

test('parseDeviceCode finds the one-time code', () => {
  assert.equal(D.parseDeviceCode('! First copy your one-time code: 1A2B-3C4D\nPress Enter to open github.com'), '1A2B-3C4D');
  assert.equal(D.parseDeviceCode('nothing here'), null);
});

test('startDeviceLogin hands back the code, then reports done after gh exits cleanly', async () => {
  const { proc, spawn, calls } = fakeGh();
  let setup = 0;
  const p = D.startDeviceLogin(spawn as any, async () => { setup++; });
  proc.stderr.write('! First copy your one-time code: ABCD-1234\n');
  assert.deepEqual(await p, { code: 'ABCD-1234', url: D.DEVICE_URL });
  assert.equal(calls[0].cmd, 'gh');
  assert.deepEqual(calls[0].args, ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web']);
  assert.equal(calls[0].env.GH_BROWSER, 'true');
  assert.equal(D.deviceStatus().state, 'waiting');
  // A second start while waiting returns the same code instead of a new process.
  assert.deepEqual(await D.startDeviceLogin(spawn as any), { code: 'ABCD-1234', url: D.DEVICE_URL });
  assert.equal(calls.length, 1);
  proc.stderr.write('✓ Logged in as GustheTrader\n');
  proc.emit('exit', 0);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(D.deviceStatus(), { state: 'done', account: 'GustheTrader' });
  assert.equal(setup, 1);
});

test('a gh that is missing or quits early is reported, not hung on', async () => {
  const a = fakeGh();
  const pa = D.startDeviceLogin(a.spawn as any);
  a.proc.emit('error', Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }));
  await assert.rejects(pa, /not installed/);
  const b = fakeGh();
  const pb = D.startDeviceLogin(b.spawn as any);
  b.proc.stderr.write('error connecting to api.github.com\n');
  b.proc.emit('exit', 1);
  await assert.rejects(pb, /error connecting/);
  assert.equal(D.deviceStatus().state, 'error');
});

test('a cancelled sign-in stays idle when gh exits afterwards, and per-person sign-ins are kept apart', async () => {
  const { EventEmitter } = await import('node:events');
  const mk = () => {
    const proc: any = new EventEmitter();
    proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter(); proc.stdin = { write() {} };
    proc.kill = () => setImmediate(() => proc.emit('exit', 1));
    let env: any = null;
    const spawn = (_c: string, _a: string[], o: any) => { env = o.env; setImmediate(() => proc.stdout.emit('data', Buffer.from('First copy your one-time code: WXYZ-9876\n'))); return proc; };
    return { proc, spawn, env: () => env };
  };
  const a = mk();
  const code = await D.startDeviceLoginFor('user:usr_a', { GH_CONFIG_DIR: '/tmp/gh-a' }, a.spawn as any);
  assert.equal(code.code, 'WXYZ-9876');
  assert.equal(a.env().GH_CONFIG_DIR, '/tmp/gh-a', "this person's own gh folder");
  assert.equal(D.deviceStatus('user:usr_a').state, 'waiting');
  assert.equal(D.deviceStatus('user:usr_b').state, 'idle', 'another person is not affected');
  D.cancelDeviceLogin('user:usr_a');
  await new Promise((r) => setTimeout(r, 20)); // gh exits non-zero after the kill
  assert.deepEqual(D.deviceStatus('user:usr_a'), { state: 'idle' });
});

test('two starts before gh prints its code share one gh process and one code', async () => {
  const { EventEmitter } = await import('node:events');
  let spawned = 0;
  const proc: any = new EventEmitter();
  proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter(); proc.stdin = { write() {} }; proc.kill = () => {};
  const spawn = () => { spawned++; setTimeout(() => proc.stdout.emit('data', Buffer.from('First copy your one-time code: QQQQ-1111\n')), 10); return proc; };
  try {
    const [a, b] = await Promise.all([D.startDeviceLoginFor('user:usr_twice', {}, spawn as any), D.startDeviceLoginFor('user:usr_twice', {}, spawn as any)]);
    assert.equal(spawned, 1);
    assert.deepEqual(a, b);
  } finally {
    D.cancelDeviceLogin('user:usr_twice'); // always stops the fake sign-in and its timer
  }
});
