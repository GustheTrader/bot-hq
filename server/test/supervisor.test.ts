import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  applyServiceExports, checkHealth, groupAlive, parseServices, parseServicesIn, procIdentity, ServiceConfigError, ServiceLog, shutdownBackstopMs, Supervisor, SupervisorBusyError,
  type ServiceDef, type ServiceEvent, type ServiceStatus,
} from '../src/supervisor.js';

// Real child processes throughout: a tiny node HTTP server written to a temp folder stands in for Build-flow.

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'supervisor-'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
}

/** A service: answers /health 200 (500 while FAIL_FILE exists); with KID_FILE it starts a grandchild that ignores SIGTERM and writes its pid there. */
const SERVER = String.raw`
const http = require('node:http'); const fs = require('node:fs'); const { spawn } = require('node:child_process');
if (process.env.KID_FILE) {
  const k = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"], { stdio: 'ignore' });
  fs.writeFileSync(process.env.KID_FILE, String(k.pid));
}
http.createServer((req, res) => {
  const bad = process.env.FAIL_FILE && fs.existsSync(process.env.FAIL_FILE);
  res.statusCode = bad ? 500 : 200; res.end(bad ? 'sick' : 'ok ' + process.env.GREETING);
}).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('listening on', process.env.PORT));
`;

function serverScript(dir: string) {
  const f = path.join(dir, 'svc.cjs');
  fs.writeFileSync(f, SERVER);
  return f;
}

function def(over: Partial<ServiceDef> & { name: string }): ServiceDef {
  return { label: over.name, cmd: null, args: [], cwd: null, env: {}, envFiles: [], inheritEnv: false, health: null, exports: {}, stopGraceMs: 2000, ...over };
}

function httpService(name: string, dir: string, port: number, extra: Partial<ServiceDef> = {}, health: Partial<NonNullable<ServiceDef['health']>> = {}): ServiceDef {
  return def({
    name, cmd: process.execPath, args: [serverScript(dir)], env: { PORT: String(port), ...(extra.env ?? {}) },
    health: { kind: 'http', target: `http://127.0.0.1:${port}/health`, everyMs: 200, timeoutMs: 1000, failures: 2, startupMs: 10_000, ...health },
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'env')),
  });
}

async function until<T>(what: string, fn: () => T | undefined | null | false, timeoutMs = 10_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

const one = (s: Supervisor, name: string) => s.status().find((x) => x.name === name)!;
const quiet = () => {};

// ---------------------------------------------------------------- configuration

test('off by default: no SERVICES means no services, nothing to start and no exports', async () => {
  assert.deepEqual(parseServices(undefined), []);
  assert.deepEqual(parseServices('  '), []);
  assert.deepEqual(parseServices('[]'), []);
  const e: Record<string, string | undefined> = {};
  assert.deepEqual(applyServiceExports(parseServices(undefined, e), e), []);
  assert.deepEqual(e, {});
  const dir = tmp();
  const s = new Supervisor([], { dir: path.join(dir, 'services'), log: quiet });
  await s.start();
  assert.equal(s.size, 0);
  assert.deepEqual(s.status(), []);
  assert.deepEqual(s.healthSummary(), { ok: true, services: [] });
  await s.stop();
});

test('SERVICES: list or object form, ${VAR} expansion, defaults, exports only fill what is unset', () => {
  const e = { DATA_DIR: '/srv/bhq', BUILDFLOW_URL: 'http://already' } as Record<string, string | undefined>;
  const defs = parseServices(JSON.stringify({
    redis: { label: 'Redis', cmd: 'redis-server', args: ['--port', 6390, '--dir', '${DATA_DIR}/redis'], health: { redis: '127.0.0.1:6390' } },
    buildflow: { cmd: 'node', args: ['server.js'], cwd: '${DATA_DIR}/bf', env: { PORT: 3320, X: true }, health: { http: 'http://127.0.0.1:3320/health', failures: 5 },
      exports: { BUILDFLOW_URL: 'http://127.0.0.1:3320' } },
    homeservice: { health: { http: 'http://127.0.0.1:3410/' }, exports: { HOMESERVICE_URL: 'http://127.0.0.1:3410' } },
    off: { cmd: 'x', enabled: false },
  }), e);
  assert.deepEqual(defs.map((d) => d.name), ['redis', 'buildflow', 'homeservice']);
  assert.deepEqual(defs[0].args, ['--port', '6390', '--dir', '/srv/bhq/redis']);
  assert.equal(defs[0].label, 'Redis');
  assert.deepEqual(defs[0].health, { kind: 'redis', target: '127.0.0.1:6390', everyMs: 5000, timeoutMs: 3000, failures: 3, startupMs: 60_000 });
  assert.equal(defs[1].cwd, '/srv/bhq/bf');
  assert.deepEqual(defs[1].env, { PORT: '3320', X: '1' });
  assert.equal(defs[1].health?.failures, 5);
  assert.equal(defs[2].cmd, null, 'no cmd = watched only');
  assert.deepEqual(applyServiceExports(defs, e), ['HOMESERVICE_URL']);
  assert.equal(e.BUILDFLOW_URL, 'http://already', 'a value already set wins');
  assert.equal(e.HOMESERVICE_URL, 'http://127.0.0.1:3410');
  // Set to empty on purpose (BUILDFLOW_URL= turns Build-flow off): the environment still wins, as with config.json.
  const off: Record<string, string | undefined> = { BUILDFLOW_URL: '' };
  assert.deepEqual(applyServiceExports(defs, off), ['HOMESERVICE_URL']);
  assert.equal(off.BUILDFLOW_URL, '');
});

test('SERVICES: a relative DATA_DIR is made absolute before ${DATA_DIR} is expanded, so a child never resolves it from its own cwd', () => {
  const defs = parseServicesIn({ DATA_DIR: 'rel-data', SERVICES: JSON.stringify([{ name: 'r', cmd: 'redis-server', args: ['--dir', '${DATA_DIR}/redis'],
    env: { LOGS: '${DATA_DIR}/logs' }, envFiles: ['${DATA_DIR}/r.env'], exports: { R_DIR: '${DATA_DIR}/redis' } }]) });
  const abs = path.resolve('rel-data');
  assert.deepEqual(defs[0].args, ['--dir', `${abs}/redis`]);
  assert.equal(defs[0].env.LOGS, `${abs}/logs`);
  assert.deepEqual(defs[0].envFiles, [`${abs}/r.env`]);
  assert.equal(defs[0].exports.R_DIR, `${abs}/redis`);
  assert.deepEqual(parseServicesIn({}), []);
});

test('the exit backstop on SIGTERM waits longer than the longest stopGraceMs', () => {
  assert.equal(shutdownBackstopMs([]), 15_000);
  assert.equal(shutdownBackstopMs([def({ name: 'a', cmd: 'x', stopGraceMs: 5000 })]), 15_000);
  assert.ok(shutdownBackstopMs([def({ name: 'a', cmd: 'x', stopGraceMs: 5000 }), def({ name: 'b', cmd: 'y', stopGraceMs: 30_000 })]) > 30_000);
});

test('SERVICES: mistakes are refused with a message that says what is wrong', () => {
  const bad = (v: unknown, re: RegExp) => assert.throws(() => parseServices(typeof v === 'string' ? v : JSON.stringify(v), {}), (err: any) => err instanceof ServiceConfigError && re.test(err.message));
  bad('[', /not valid JSON/);
  bad('"x"', /must be a list/);
  bad([{ name: 'Bad Name', cmd: 'x' }], /name must be lowercase and start with a letter/);
  bad([{ name: '1st', cmd: 'x' }], /name must be lowercase and start with a letter/);
  bad([{ name: 'a', cmd: 'x' }, { name: 'a', cmd: 'y' }], /"a" is given twice/);
  bad([{ name: 'a' }], /give a cmd to run it, a health check to watch it/);
  bad([{ name: 'a', cmd: 'x', bogus: 1 }], /unknown key "bogus"/);
  bad([{ name: 'a', health: { http: 'x', tcp: 'h:1' } }], /exactly one of http, tcp or redis/);
  bad([{ name: 'a', health: { tcp: 'nohost' } }], /must be host:port/);
  bad([{ name: 'a', health: { http: 'ftp://x/' } }], /must be http/);
  bad([{ name: 'a', cmd: 'x', args: ['${NOPE}'] }], /uses \$\{NOPE\}, which is not set/);
  bad([{ name: 'a', cmd: 'x', health: { tcp: 'h:1', everyMs: -1 } }], /everyMs must be a positive whole number/);
});

// ---------------------------------------------------------------- managed services

test('a killed child is back up and healthy within 10 s, its output in the log, its state in state.json', async () => {
  const dir = tmp();
  const port = await freePort();
  const events: ServiceEvent[] = [];
  const s = new Supervisor([httpService('web', dir, port, { env: { GREETING: 'hello' } })], { dir: path.join(dir, 'services'), log: quiet });
  s.on('event', (e) => events.push(e));
  await s.start();
  await until('first healthy answer', () => one(s, 'web').state === 'up');
  const first = one(s, 'web').pid!;
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'ok hello', 'env reaches the child');

  const killedAt = Date.now();
  process.kill(first, 'SIGKILL');
  await until('a restart', () => one(s, 'web').pid !== first && one(s, 'web').state === 'up');
  const took = Date.now() - killedAt;
  assert.ok(took < 10_000, `back in ${took} ms`);
  assert.ok(took < 4_000, `first restart is fast (${took} ms)`);
  const st: ServiceStatus = one(s, 'web');
  assert.equal(st.starts, 2);
  assert.equal(st.restarts, 1);
  assert.deepEqual({ code: st.lastExit?.code, signal: st.lastExit?.signal }, { code: null, signal: 'SIGKILL' });
  assert.equal(st.lastReason, 'killed by SIGKILL');
  assert.equal(st.health?.ok, true);
  assert.ok(events.some((e) => e.kind === 'restarting' && /killed by SIGKILL/.test(e.detail)));
  assert.equal(s.recentEvents(1)[0].kind, 'up', 'newest first');

  const state = JSON.parse(fs.readFileSync(path.join(dir, 'services', 'state.json'), 'utf8'));
  assert.equal(state.supervisorPid, process.pid);
  assert.equal(state.services.web.pid, st.pid);
  assert.equal(state.services.web.restarts, 1);
  const log = fs.readFileSync(path.join(dir, 'services', 'web.log'), 'utf8');
  assert.equal(log.match(/listening on/g)?.length, 2, 'both runs wrote to the log');
  assert.match(log, /exited: signal SIGKILL/);

  await s.stop();
  assert.equal(one(s, 'web').state, 'stopped');
  assert.ok(!alive(st.pid!));
});

test('a crash loop backs off: 1x, 2x, 4x the first delay up to the cap', async () => {
  const dir = tmp();
  const delays: number[] = [];
  const s = new Supervisor([def({ name: 'crash', cmd: process.execPath, args: ['-e', 'process.exit(3)'] })], { dir, restartMinMs: 100, restartMaxMs: 400, log: quiet });
  s.on('event', (e: ServiceEvent) => { if (e.kind === 'restarting') delays.push(Number(/in ([\d.]+) s/.exec(e.detail)![1]) * 1000); });
  await s.start();
  await until('five restarts', () => delays.length >= 5);
  await s.stop();
  assert.deepEqual(delays.slice(0, 5), [100, 200, 400, 400, 400]);
  assert.equal(one(s, 'crash').lastReason, 'exited with code 3');
  assert.equal(one(s, 'crash').state, 'stopped');
});

test('the crash count starts again after a stable run', async () => {
  const dir = tmp();
  const port = await freePort();
  const delays: number[] = [];
  const s = new Supervisor([httpService('web', dir, port)], { dir, restartMinMs: 200, stableMs: 300, log: quiet });
  s.on('event', (e: ServiceEvent) => { if (e.kind === 'restarting') delays.push(Number(/in ([\d.]+) s/.exec(e.detail)![1]) * 1000); });
  await s.start();
  for (let i = 0; i < 3; i++) {
    await until('up', () => one(s, 'web').state === 'up');
    await sleep(400); // longer than stableMs
    const pid = one(s, 'web').pid!;
    process.kill(pid, 'SIGKILL');
    await until('restarted', () => one(s, 'web').pid && one(s, 'web').pid !== pid);
  }
  await s.stop();
  assert.deepEqual(delays, [200, 200, 200]);
});

test('failing health checks kill and restart a service that is still running', async () => {
  const dir = tmp();
  const port = await freePort();
  const failFile = path.join(dir, 'fail');
  const s = new Supervisor([httpService('web', dir, port, { env: { FAIL_FILE: failFile } })], { dir, restartMinMs: 100, log: quiet });
  const events: ServiceEvent[] = [];
  s.on('event', (e) => events.push(e));
  await s.start();
  await until('up', () => one(s, 'web').state === 'up');
  const first = one(s, 'web').pid!;
  fs.writeFileSync(failFile, '');
  await until('unhealthy', () => one(s, 'web').state === 'unhealthy');
  assert.equal(one(s, 'web').pid, first, 'one failure is not enough');
  // Healthy again as soon as it is restarted (the file goes once the restart is on its way).
  await until('restart for health', () => one(s, 'web').state === 'restarting' || one(s, 'web').pid !== first);
  fs.rmSync(failFile);
  await until('up again', () => one(s, 'web').state === 'up' && one(s, 'web').pid !== first);
  assert.ok(!alive(first), 'the sick process was stopped');
  assert.match(one(s, 'web').lastReason!, /health check failed 2 times \(HTTP 500\)/);
  assert.ok(events.some((e) => e.kind === 'unhealthy' && e.detail === 'HTTP 500'));
  await s.stop();
});

test('a start that never becomes healthy is restarted after startupMs', async () => {
  const dir = tmp();
  const port = await freePort();
  const other = await freePort();
  // Listens on one port, checked on another: never healthy.
  const d = httpService('web', dir, port, {}, { target: `http://127.0.0.1:${other}/`, startupMs: 600 });
  const s = new Supervisor([d], { dir, restartMinMs: 100, log: quiet });
  await s.start();
  await until('restarted', () => one(s, 'web').starts >= 2, 5000);
  assert.match(one(s, 'web').lastReason!, /not healthy within 0.6 s/);
  await s.stop();
});

test('stop takes down the whole process group, including a grandchild that ignores SIGTERM', async () => {
  const dir = tmp();
  const port = await freePort();
  const kidFile = path.join(dir, 'kid.pid');
  const d = httpService('web', dir, port, { env: { KID_FILE: kidFile }, stopGraceMs: 500 });
  const s = new Supervisor([d], { dir, log: quiet });
  await s.start();
  await until('up', () => one(s, 'web').state === 'up');
  const pid = one(s, 'web').pid!;
  const kid = Number(await until('grandchild', () => fs.existsSync(kidFile) && fs.readFileSync(kidFile, 'utf8')));
  assert.ok(alive(kid));
  const t = Date.now();
  await s.stop();
  assert.ok(!alive(pid), 'the service is gone');
  assert.ok(!alive(kid), 'its grandchild is gone (SIGKILL after the grace period)');
  assert.ok(!groupAlive(pid));
  assert.ok(Date.now() - t >= 450, 'the grace period was given');
});

test('when the leader dies, what it left in its group is cleared before the restart', async () => {
  const dir = tmp();
  const port = await freePort();
  const kidFile = path.join(dir, 'kid.pid');
  const s = new Supervisor([httpService('web', dir, port, { env: { KID_FILE: kidFile } })], { dir, restartMinMs: 100, log: quiet });
  await s.start();
  await until('up', () => one(s, 'web').state === 'up');
  const kid = Number(await until('grandchild', () => fs.existsSync(kidFile) && fs.readFileSync(kidFile, 'utf8')));
  fs.rmSync(kidFile);
  process.kill(one(s, 'web').pid!, 'SIGKILL');
  await until('old grandchild gone', () => !alive(kid), 3000);
  await until('up again', () => one(s, 'web').starts === 2 && one(s, 'web').state === 'up');
  await s.stop();
});

test('the owner restart starts it again at once and resets the crash count', async () => {
  const dir = tmp();
  const port = await freePort();
  const s = new Supervisor([httpService('web', dir, port)], { dir, restartMinMs: 5000, log: quiet });
  await s.start();
  await until('up', () => one(s, 'web').state === 'up');
  const pid = one(s, 'web').pid!;
  const t = Date.now();
  assert.equal(await s.restart('web'), true);
  await until('up again', () => one(s, 'web').state === 'up' && one(s, 'web').pid !== pid);
  assert.ok(Date.now() - t < 4000, 'not the 5 s backoff');
  assert.equal(one(s, 'web').lastReason, 'restarted by the owner');
  assert.equal(await s.restart('nope'), false);
  await s.stop();
});

test('an owner restart while a health restart is still stopping the old group starts one new process, not two', async () => {
  const dir = tmp();
  const port = await freePort();
  const failFile = path.join(dir, 'fail');
  const kidFile = path.join(dir, 'kid.pid');
  // The grandchild ignores SIGTERM: after the leader is gone the group takes the whole grace period to stop.
  const s = new Supervisor([httpService('web', dir, port, { env: { FAIL_FILE: failFile, KID_FILE: kidFile }, stopGraceMs: 1500 })], { dir, restartMinMs: 100, log: quiet });
  const started: number[] = [];
  s.on('event', (e: ServiceEvent) => { if (e.kind === 'started') started.push(Number(/pid (\d+)/.exec(e.detail)![1])); });
  try {
    await s.start();
    await until('up', () => one(s, 'web').state === 'up');
    fs.writeFileSync(failFile, '');
    await until('health restart under way, leader gone, group still stopping', () => one(s, 'web').pid === null && one(s, 'web').starts === 1);
    fs.rmSync(failFile);
    assert.equal(await s.restart('web'), true);
    await until('up again', () => one(s, 'web').state === 'up' && one(s, 'web').pid !== null);
    await sleep(800); // well past restartMinMs, when the health restart's own start would come
    assert.equal(one(s, 'web').starts, 2, `one new start, not two (started: ${started.join(', ')})`);
    assert.equal(started.slice(1).filter(alive).length, 1, 'exactly one new process runs');
    assert.equal(one(s, 'web').lastReason, 'restarted by the owner');
  } finally { await s.stop(); }
  assert.ok(!started.some(alive), 'nothing left running');
});

test('a command that does not exist is retried with backoff and says why', async () => {
  const dir = tmp();
  const s = new Supervisor([def({ name: 'ghost', cmd: path.join(dir, 'no-such-binary') })], { dir, restartMinMs: 100, log: quiet });
  await s.start();
  await until('two tries', () => one(s, 'ghost').starts >= 2 || one(s, 'ghost').restarts >= 2);
  assert.match(one(s, 'ghost').lastReason!, /ENOENT|could not run/);
  await s.stop();
});

// ---------------------------------------------------------------- watched services

test('watched only (tcp): nothing is started, the state follows the port', async () => {
  const port = await freePort();
  const server = net.createServer((c) => { c.on('error', () => {}); c.end(); });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  const dir = tmp();
  const s = new Supervisor([def({ name: 'redis', label: 'Redis', health: { kind: 'tcp', target: `127.0.0.1:${port}`, everyMs: 100, timeoutMs: 500, failures: 1, startupMs: 1000 } })], { dir, log: quiet });
  await s.start();
  await until('up', () => one(s, 'redis').state === 'up');
  assert.equal(one(s, 'redis').managed, false);
  assert.equal(one(s, 'redis').pid, null);
  assert.equal(await s.restart('redis'), false, 'a watched service is not ours to restart');
  await new Promise<void>((r) => server.close(() => r()));
  await until('down', () => one(s, 'redis').state === 'down');
  assert.match(one(s, 'redis').health!.error!, /ECONNREFUSED/);
  assert.deepEqual(s.healthSummary(), { ok: false, services: [{ name: 'redis', ok: false, state: 'down' }] });
  await s.stop();
  assert.equal(fs.existsSync(path.join(dir, 'redis.log')), false, 'no log for a service we do not run');
});

const redisServer = ['/usr/bin/redis-server', '/usr/local/bin/redis-server'].find((p) => fs.existsSync(p));

test('Redis managed: redis-server started, PING over RESP, kill -9 and back', { skip: !redisServer && 'redis-server is not installed' }, async () => {
  const dir = tmp();
  const port = await freePort();
  const s = new Supervisor([def({
    name: 'redis', cmd: redisServer!, args: ['--port', String(port), '--bind', '127.0.0.1', '--dir', dir, '--save', '', '--appendonly', 'no'],
    health: { kind: 'redis', target: `127.0.0.1:${port}`, everyMs: 200, timeoutMs: 1000, failures: 2, startupMs: 10_000 },
  })], { dir: path.join(dir, 'services'), log: quiet });
  await s.start();
  await until('up', () => one(s, 'redis').state === 'up');
  await checkHealth({ kind: 'redis', target: `127.0.0.1:${port}`, timeoutMs: 1000 });
  const pid = one(s, 'redis').pid!;
  const t = Date.now();
  process.kill(pid, 'SIGKILL');
  await until('back', () => one(s, 'redis').state === 'up' && one(s, 'redis').pid !== pid);
  assert.ok(Date.now() - t < 10_000);
  await s.stop();
  await assert.rejects(checkHealth({ kind: 'redis', target: `127.0.0.1:${port}`, timeoutMs: 500 }));
});

test('a plain TCP listener is not Redis', async () => {
  const port = await freePort();
  const server = net.createServer((c) => { c.on('error', () => {}); c.end('HTTP/1.1 400 Bad Request\r\n\r\n'); });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  await assert.rejects(checkHealth({ kind: 'redis', target: `127.0.0.1:${port}`, timeoutMs: 1000 }), /Redis answered "HTTP\/1.1 400/);
  await checkHealth({ kind: 'tcp', target: `127.0.0.1:${port}`, timeoutMs: 1000 });
  server.close();
});

// ---------------------------------------------------------------- Bot HQ killed, two at once, logs

const serverDir = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const tsxImport = pathToFileURL(path.resolve(serverDir, '../node_modules/tsx/dist/esm/index.mjs')).href;

test('Bot HQ killed with -9: the watchdog stops its services; the next start reaps anything left', async () => {
  const dir = tmp();
  const port = await freePort();
  const parent = path.join(dir, 'parent.mts');
  const d = httpService('web', dir, port);
  const defs = [d];
  // redis-server writes its process title over its environment: the watchdog must still know it (by start time).
  if (redisServer) {
    const rport = await freePort();
    defs.push(def({ name: 'redis', cmd: redisServer, args: ['--port', String(rport), '--bind', '127.0.0.1', '--dir', dir, '--save', '', '--appendonly', 'no'],
      health: { kind: 'redis', target: `127.0.0.1:${rport}`, everyMs: 200, timeoutMs: 1000, failures: 2, startupMs: 10_000 } }));
  }
  fs.writeFileSync(parent, `
    import { Supervisor } from ${JSON.stringify(pathToFileURL(path.join(serverDir, 'src', 'supervisor.ts')).href)};
    const s = new Supervisor(${JSON.stringify(defs)}, { dir: ${JSON.stringify(path.join(dir, 'services'))}, watchdog: true, log: () => {} });
    await s.start();
    const t = setInterval(() => { const x = s.status(); if (x.every((y) => y.state === 'up')) { console.log('PIDS ' + x.map((y) => y.pid).join(',')); clearInterval(t); } }, 50);
    setInterval(() => {}, 1000);
  `);
  const p = spawn(process.execPath, ['--import', tsxImport, parent], { stdio: ['ignore', 'pipe', 'inherit'] });
  const pids = await new Promise<number[]>((resolve, reject) => {
    let out = '';
    p.stdout!.on('data', (b) => { out += b; const m = /PIDS ([\d,]+)\n/.exec(out); if (m) resolve(m[1].split(',').map(Number)); });
    p.once('exit', () => reject(new Error('parent exited early')));
  });
  assert.equal(pids.length, defs.length);
  assert.ok(pids.every(alive));
  p.kill('SIGKILL');
  const t = Date.now();
  await until('watchdog stops the orphans', () => !pids.some(alive), 8000);
  assert.ok(Date.now() - t < 8000);

  // No watchdog this time (a container's init killed it, say): the next start reaps the leftover itself.
  const orphan = spawn(process.execPath, [serverScript(dir)], { detached: true, stdio: 'ignore', env: { PATH: process.env.PATH, PORT: String(port) } });
  orphan.unref();
  // A pid listed with another start time is some other process that got the number: never touched.
  const stranger = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  stranger.unref();
  await sleep(100);
  fs.writeFileSync(path.join(dir, 'services', 'state.json'), JSON.stringify({ supervisorPid: 999_999_999, services: {
    web: { pid: orphan.pid, procStart: procIdentity(orphan.pid!)!.start },
    redis: { pid: stranger.pid, procStart: '1' },
  } }));
  const s = new Supervisor([d], { dir: path.join(dir, 'services'), log: quiet });
  await s.start();
  assert.ok(!alive(orphan.pid!), 'leftover reaped before starting a new one');
  assert.ok(alive(stranger.pid!), 'a pid that is not ours is left alone');
  process.kill(-stranger.pid!, 'SIGKILL');
  await until('up', () => one(s, 'web').state === 'up');
  await s.stop();
});

test('Bot HQ killed with -9: the watchdog gives each service its own stopGraceMs before SIGKILL', async () => {
  const dir = tmp();
  const doneFile = path.join(dir, 'clean');
  // A service whose clean shutdown takes 6 s (longer than the old fixed 5 s); its stopGraceMs allows 9 s.
  const slow = path.join(dir, 'slow.cjs');
  fs.writeFileSync(slow, `process.on('SIGTERM', () => setTimeout(() => { require('node:fs').writeFileSync(${JSON.stringify(doneFile)}, 'clean'); process.exit(0); }, 6000)); setInterval(() => {}, 1000); console.log('ready');`);
  const parent = path.join(dir, 'parent.mts');
  fs.writeFileSync(parent, `
    import { Supervisor } from ${JSON.stringify(pathToFileURL(path.join(serverDir, 'src', 'supervisor.ts')).href)};
    const s = new Supervisor(${JSON.stringify([def({ name: 'slow', cmd: process.execPath, args: [slow], stopGraceMs: 9000 })])}, { dir: ${JSON.stringify(path.join(dir, 'services'))}, watchdog: true, log: () => {} });
    await s.start();
    console.log('PID ' + s.status()[0].pid);
    setInterval(() => {}, 1000);
  `);
  const p = spawn(process.execPath, ['--import', tsxImport, parent], { stdio: ['ignore', 'pipe', 'inherit'] });
  let pid = 0;
  try {
    pid = await new Promise<number>((resolve, reject) => {
      let out = '';
      p.stdout!.on('data', (b) => { out += b; const m = /PID (\d+)\n/.exec(out); if (m) resolve(Number(m[1])); });
      p.once('exit', () => reject(new Error('parent exited early')));
    });
    await until('ready', () => fs.existsSync(path.join(dir, 'services', 'slow.log')) && /ready/.test(fs.readFileSync(path.join(dir, 'services', 'slow.log'), 'utf8')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'services', 'state.json'), 'utf8')).services.slow.stopGraceMs, 9000, 'the grace is in state.json');
    p.kill('SIGKILL');
    await until('stopped', () => !alive(pid), 15_000);
    assert.equal(fs.existsSync(doneFile), true, 'it finished its clean shutdown instead of being SIGKILLed at 5 s');
  } finally {
    p.kill('SIGKILL');
    if (pid) { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } }
  }
});

test('a second Bot HQ on the same data folder leaves the first one\'s services alone', async () => {
  const dir = tmp();
  const port = await freePort();
  const d = httpService('web', dir, port);
  // The first supervisor is another process (a test helper sharing this folder), so its pid is alive and not ours.
  const first = spawn(process.execPath, ['--import', tsxImport, '--input-type=module', '-e', `
    const { Supervisor } = await import(${JSON.stringify(pathToFileURL(path.join(serverDir, 'src', 'supervisor.ts')).href)});
    const s = new Supervisor([${JSON.stringify(d)}], { dir: ${JSON.stringify(dir)}, log: () => {} });
    await s.start();
    const t = setInterval(() => { if (s.status()[0].state === 'up') { console.log('UP'); clearInterval(t); } }, 50);
    process.on('SIGTERM', () => s.stop().then(() => process.exit(0)));
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  let childPid = 0;
  const s = new Supervisor([d], { dir, log: quiet });
  try {
    await new Promise<void>((resolve, reject) => {
      first.stdout!.on('data', (b) => { if (String(b).includes('UP')) resolve(); });
      first.once('exit', () => reject(new Error('the first Bot HQ exited early')));
    });
    childPid = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).services.web.pid;
    await assert.rejects(s.start(), SupervisorBusyError);
    assert.ok(alive(childPid), 'the first one\'s service still runs');
  } finally {
    // Also when an assertion failed: never leave the helper and its service holding the port.
    await s.stop();
    first.kill('SIGTERM');
    if (!childPid) { try { childPid = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).services.web.pid ?? 0; } catch { /* never started */ } }
    if (childPid) await until('first stopped', () => !alive(childPid), 5000).catch(() => { try { process.kill(-childPid, 'SIGKILL'); } catch { /* gone */ } });
  }
  assert.ok(!alive(childPid));
});

test('logs are capped: the file rolls over to <name>.log.1', () => {
  const dir = tmp();
  const log = new ServiceLog(path.join(dir, 'x.log'), 100);
  for (let i = 0; i < 12; i++) log.write(`line ${String(i).padStart(3, '0')}\n`); // 9 bytes each
  log.close();
  const now = fs.readFileSync(path.join(dir, 'x.log'), 'utf8');
  const old = fs.readFileSync(path.join(dir, 'x.log.1'), 'utf8');
  assert.ok(now.length <= 100 && old.length <= 100);
  assert.equal(old + now, Array.from({ length: 12 }, (_, i) => `line ${String(i).padStart(3, '0')}\n`).join(''));
});

test('profile: SERVICES exports reach the environment at load, and a bad SERVICES refuses to start', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ SERVICES: [{ name: 'bf', health: { http: 'http://127.0.0.1:3320/' }, exports: { BUILDFLOW_URL: 'http://127.0.0.1:3320', LOGS: '${DATA_DIR}/x' } }] }));
  const run = (env: Record<string, string>) => spawnSync(process.execPath, ['--import', tsxImport, '--input-type=module', '-e', `
    await import(${JSON.stringify(pathToFileURL(path.join(serverDir, 'src', 'profile.ts')).href)});
    console.log('RESULT ' + JSON.stringify({ bf: process.env.BUILDFLOW_URL ?? null, logs: process.env.LOGS ?? null }));
  `], { env: { PATH: process.env.PATH!, ...env }, encoding: 'utf8', timeout: 30_000 });
  const ok = run({ DATA_DIR: dir });
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout.split('RESULT ')[1]), { bf: 'http://127.0.0.1:3320', logs: `${dir}/x` });
  const bad = run({ DATA_DIR: dir, SERVICES: '[{"name":"x"}]' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /refusing to start: SERVICES "x": give a cmd/);
  const none = run({ DATA_DIR: tmp() });
  assert.deepEqual(JSON.parse(none.stdout.split('RESULT ')[1]), { bf: null, logs: null });
});
