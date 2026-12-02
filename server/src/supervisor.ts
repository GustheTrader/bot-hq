import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { HealthKind, ServiceEvent, ServiceState, ServiceStatus } from './types.js';

export type { HealthKind, ServiceEvent, ServiceState, ServiceStatus };

/**
 * Service supervisor (LC-03): starts, watches and restarts the apps Bot HQ sits in front of (Build-flow, Home Service,
 * Code Mode) and Redis, or only watches them when something else runs them.
 *
 * Off by default. The services come from one setting, SERVICES (config.json or the environment), see docs/PROFILE.md.
 * Without it nothing is started or watched, so the Zo server, where each app is its own Zo service, is unchanged.
 *
 * - Managed service (has `cmd`): spawned in its own process group (detached), stdout/stderr to
 *   <dir>/<name>.log (size-capped, one older file kept). An exit is seen at once (the child's 'exit'); the restart
 *   comes after 1 s, doubling for each quick crash in a row up to 30 s, back to 1 s after a minute of uptime.
 *   N health failures in a row (or no healthy answer within startupMs of a start) kill the group and restart it.
 *   Stopping sends SIGTERM to the whole group, then SIGKILL after the grace period, so npm/tsx/wrangler
 *   grandchildren never outlive it.
 * - Watched service (no `cmd`): health-checked only (e.g. Redis in its own compose container).
 * - Health: an HTTP URL (any 2xx), a TCP connect, or a Redis PING over RESP (no client library).
 *
 * If Bot HQ itself dies without stopping them (kill -9), two things clean up: a tiny watchdog process that notices
 * its parent is gone and stops the groups listed in state.json, and on the next start the supervisor reaps any
 * group still listed there (identified by pid and process start time, so a reused pid is never hit). Node has no
 * PR_SET_PDEATHSIG; in a container, tini (`init: true`) reaps as well.
 *
 * This module does not touch the database or the routes; services-wiring.ts connects it to Bot HQ.
 */

export class ServiceConfigError extends Error {}
export class SupervisorBusyError extends Error {}

const pidAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; } };

export interface HealthDef {
  kind: HealthKind;
  /** URL for http, host:port for tcp and redis. */
  target: string;
  everyMs: number;
  timeoutMs: number;
  /** Failures in a row (once up) that restart a managed service. */
  failures: number;
  /** How long a fresh start may take to answer healthy before it counts as failed. */
  startupMs: number;
}

export interface ServiceDef {
  name: string;
  label: string;
  /** null = watched only (something else runs it). */
  cmd: string | null;
  args: string[];
  cwd: string | null;
  /** Values for the child's environment (after envFiles). */
  env: Record<string, string>;
  /** dotenv-style files read at each start; later files and `env` win. */
  envFiles: string[];
  /** Pass Bot HQ's whole environment to the child (default: only PATH, HOME, USER, LANG, TZ, NODE_ENV). */
  inheritEnv: boolean;
  health: HealthDef | null;
  /** Environment variables Bot HQ itself should read for this service, set when not already set (e.g. BUILDFLOW_URL). */
  exports: Record<string, string>;
  stopGraceMs: number;
}

type Env = Record<string, string | undefined>;

const NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const VAR = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KEYS = new Set(['name', 'label', 'cmd', 'args', 'cwd', 'env', 'envFiles', 'inheritEnv', 'health', 'exports', 'stopGraceMs', 'enabled']);
const HEALTH_KEYS = new Set(['http', 'tcp', 'redis', 'everyMs', 'timeoutMs', 'failures', 'startupMs']);

/** ${NAME} from the environment. An unknown name is a configuration error, so a typo never becomes an empty path. */
export function expand(s: string, e: Env, where: string): string {
  return s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, n: string) => {
    const v = e[n];
    if (v === undefined) throw new ServiceConfigError(`SERVICES: ${where} uses \${${n}}, which is not set`);
    return v;
  });
}

const posInt = (v: unknown, d: number, where: string): number => {
  if (v === undefined) return d;
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) throw new ServiceConfigError(`SERVICES: ${where} must be a positive whole number`);
  return v;
};

const strList = (v: unknown, where: string): string[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' && typeof x !== 'number')) throw new ServiceConfigError(`SERVICES: ${where} must be a list of strings`);
  return v.map(String);
};

const strMap = (v: unknown, where: string): Record<string, string> => {
  if (v === undefined) return {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ServiceConfigError(`SERVICES: ${where} must be an object of NAME: value`);
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) {
    if (!VAR.test(k)) throw new ServiceConfigError(`SERVICES: ${where}: "${k}" is not a variable name`);
    if (typeof x !== 'string' && typeof x !== 'number' && typeof x !== 'boolean') throw new ServiceConfigError(`SERVICES: ${where}.${k} must be a string`);
    out[k] = typeof x === 'boolean' ? (x ? '1' : '0') : String(x);
  }
  return out;
};

function hostPort(s: string, where: string): string {
  const m = /^(.+):(\d{1,5})$/.exec(s);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 65535) throw new ServiceConfigError(`SERVICES: ${where} must be host:port, not "${s}"`);
  return s;
}

function parseHealth(raw: unknown, where: string, e: Env): HealthDef | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new ServiceConfigError(`SERVICES: ${where} must be an object like {"http": "http://127.0.0.1:3320/health"}`);
  const h = raw as Record<string, unknown>;
  for (const k of Object.keys(h)) if (!HEALTH_KEYS.has(k)) throw new ServiceConfigError(`SERVICES: ${where}: unknown key "${k}"`);
  const kinds = (['http', 'tcp', 'redis'] as const).filter((k) => h[k] !== undefined);
  if (kinds.length !== 1) throw new ServiceConfigError(`SERVICES: ${where} needs exactly one of http, tcp or redis`);
  const kind = kinds[0];
  if (typeof h[kind] !== 'string') throw new ServiceConfigError(`SERVICES: ${where}.${kind} must be a string`);
  let target = expand(h[kind] as string, e, `${where}.${kind}`);
  if (kind === 'http') {
    let u: URL;
    try { u = new URL(target); } catch { throw new ServiceConfigError(`SERVICES: ${where}.http is not a URL: "${target}"`); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ServiceConfigError(`SERVICES: ${where}.http must be http(s)`);
  } else target = hostPort(target, `${where}.${kind}`);
  return {
    kind,
    target,
    everyMs: posInt(h.everyMs, 5000, `${where}.everyMs`),
    timeoutMs: posInt(h.timeoutMs, 3000, `${where}.timeoutMs`),
    failures: posInt(h.failures, 3, `${where}.failures`),
    startupMs: posInt(h.startupMs, 60_000, `${where}.startupMs`),
  };
}

/**
 * The SERVICES setting: a JSON list of services, or an object keyed by name. Unset or empty = no services.
 * Throws a ServiceConfigError that says what is wrong.
 */
export function parseServices(raw: string | undefined, e: Env = process.env): ServiceDef[] {
  if (raw === undefined || raw.trim() === '') return [];
  let v: unknown;
  try { v = JSON.parse(raw); } catch (err: any) { throw new ServiceConfigError(`SERVICES is not valid JSON: ${err?.message ?? err}`); }
  let list: unknown[];
  if (Array.isArray(v)) list = v;
  else if (v && typeof v === 'object') list = Object.entries(v).map(([name, s]) => (s && typeof s === 'object' && !Array.isArray(s) ? { name, ...s } : s));
  else throw new ServiceConfigError('SERVICES must be a list of services (or an object keyed by name)');
  const out: ServiceDef[] = [];
  const seen = new Set<string>();
  list.forEach((item, i) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new ServiceConfigError(`SERVICES[${i}] must be an object`);
    const s = item as Record<string, unknown>;
    const name = s.name;
    if (typeof name !== 'string' || !NAME.test(name)) throw new ServiceConfigError(`SERVICES[${i}].name must be lowercase and start with a letter: a-z, then up to 31 of a-z, 0-9, - or _ (e.g. "buildflow")`);
    const at = `"${name}"`;
    for (const k of Object.keys(s)) if (!KEYS.has(k)) throw new ServiceConfigError(`SERVICES ${at}: unknown key "${k}"`);
    if (seen.has(name)) throw new ServiceConfigError(`SERVICES: "${name}" is given twice`);
    seen.add(name);
    if (s.enabled === false) return;
    if (s.enabled !== undefined && s.enabled !== true) throw new ServiceConfigError(`SERVICES ${at}.enabled must be true or false`);
    if (s.cmd !== undefined && (typeof s.cmd !== 'string' || !s.cmd.trim())) throw new ServiceConfigError(`SERVICES ${at}.cmd must be a command`);
    if (s.cwd !== undefined && typeof s.cwd !== 'string') throw new ServiceConfigError(`SERVICES ${at}.cwd must be a folder`);
    if (s.label !== undefined && typeof s.label !== 'string') throw new ServiceConfigError(`SERVICES ${at}.label must be a string`);
    if (s.inheritEnv !== undefined && typeof s.inheritEnv !== 'boolean') throw new ServiceConfigError(`SERVICES ${at}.inheritEnv must be true or false`);
    const cmd = typeof s.cmd === 'string' ? expand(s.cmd, e, `${at}.cmd`) : null;
    const health = parseHealth(s.health, `${at}.health`, e);
    if (!cmd && !health) throw new ServiceConfigError(`SERVICES ${at}: give a cmd to run it, a health check to watch it, or both`);
    const x = (m: Record<string, string>, w: string) => Object.fromEntries(Object.entries(m).map(([k, val]) => [k, expand(val, e, `${at}.${w}.${k}`)]));
    out.push({
      name,
      label: typeof s.label === 'string' && s.label.trim() ? s.label.trim() : name,
      cmd,
      args: strList(s.args, `${at}.args`).map((a, j) => expand(a, e, `${at}.args[${j}]`)),
      cwd: typeof s.cwd === 'string' ? path.resolve(expand(s.cwd, e, `${at}.cwd`)) : null,
      env: x(strMap(s.env, `${at}.env`), 'env'),
      envFiles: strList(s.envFiles, `${at}.envFiles`).map((f, j) => expand(f, e, `${at}.envFiles[${j}]`)),
      inheritEnv: s.inheritEnv === true,
      health,
      exports: x(strMap(s.exports, `${at}.exports`), 'exports'),
      stopGraceMs: posInt(s.stopGraceMs, 5000, `${at}.stopGraceMs`),
    });
  });
  return out;
}

/**
 * SERVICES from `e`, with a relative DATA_DIR made absolute first (as the profile does), so `${DATA_DIR}` in an arg,
 * env value or env file never resolves against a child's own cwd.
 */
export function parseServicesIn(e: Env = process.env): ServiceDef[] {
  return parseServices(e.SERVICES, { ...e, DATA_DIR: e.DATA_DIR ? path.resolve(e.DATA_DIR) : e.DATA_DIR });
}

/**
 * How long Bot HQ waits on SIGTERM for its services to stop before it exits anyway: past the longest stopGraceMs
 * (plus the SIGKILL that follows it), and never less than 15 s.
 */
export function shutdownBackstopMs(defs: Pick<ServiceDef, 'stopGraceMs'>[]): number {
  return Math.max(15_000, Math.max(0, ...defs.map((d) => d.stopGraceMs)) + 5_000);
}

/**
 * Set each service's exports (e.g. BUILDFLOW_URL) in `e` where not already set. A value set to empty on purpose
 * (BUILDFLOW_URL= turns Build-flow off) counts as set, as with config.json. Returns the names set.
 */
export function applyServiceExports(defs: ServiceDef[], e: Env = process.env): string[] {
  const set: string[] = [];
  for (const d of defs) for (const [k, v] of Object.entries(d.exports)) {
    if (e[k] !== undefined) continue;
    e[k] = v;
    set.push(k);
  }
  return set;
}

export function readEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

// ---------------------------------------------------------------- health checks

function splitHostPort(s: string): { host: string; port: number } {
  const i = s.lastIndexOf(':');
  return { host: s.slice(0, i).replace(/^\[|\]$/g, ''), port: Number(s.slice(i + 1)) };
}

/** Resolves when the check passes, rejects with a short reason otherwise. */
export function checkHealth(h: Pick<HealthDef, 'kind' | 'target' | 'timeoutMs'>): Promise<void> {
  if (h.kind === 'http') {
    return fetch(h.target, { signal: AbortSignal.timeout(h.timeoutMs), redirect: 'manual' }).then(
      async (r) => {
        await r.body?.cancel().catch(() => {});
        if (r.status < 200 || r.status > 299) throw new Error(`HTTP ${r.status}`);
      },
      (err: any) => { throw new Error(err?.name === 'TimeoutError' ? `no answer in ${h.timeoutMs} ms` : err?.cause?.code ?? err?.message ?? 'unreachable'); },
    );
  }
  const { host, port } = splitHostPort(h.target);
  return new Promise<void>((resolve, reject) => {
    const sock = net.connect({ host, port });
    let buf = '';
    const done = (err?: Error) => { clearTimeout(timer); sock.destroy(); err ? reject(err) : resolve(); };
    const timer = setTimeout(() => done(new Error(`no answer in ${h.timeoutMs} ms`)), h.timeoutMs);
    sock.on('error', (err: any) => done(new Error(err?.code ?? err?.message ?? 'unreachable')));
    sock.once('connect', () => {
      if (h.kind === 'tcp') return done();
      sock.write('*1\r\n$4\r\nPING\r\n');
    });
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      if (!buf.includes('\r\n')) return;
      // +PONG, or -NOAUTH when a password is set: either way Redis is up and answering.
      if (buf.startsWith('+PONG') || buf.startsWith('-NOAUTH')) done();
      else done(new Error(`Redis answered ${JSON.stringify(buf.trim().slice(0, 60))}`));
    });
  });
}

// ---------------------------------------------------------------- logs

/** Append-only log with one rotation: <file> grows to maxBytes, then becomes <file>.1. */
export class ServiceLog {
  private fd: number | null = null;
  private size = 0;
  constructor(readonly file: string, readonly maxBytes: number) {}

  write(chunk: string | Buffer) {
    const b = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    try {
      if (this.fd === null) this.open();
      if (this.size + b.length > this.maxBytes && this.size > 0) this.rotate();
      fs.writeSync(this.fd!, b);
      this.size += b.length;
    } catch { /* a full disk must not take the supervisor down */ }
  }

  private open() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    this.fd = fs.openSync(this.file, 'a', 0o600);
    this.size = fs.fstatSync(this.fd).size;
  }

  private rotate() {
    this.close();
    try { fs.renameSync(this.file, `${this.file}.1`); } catch { /* gone */ }
    this.open();
  }

  close() {
    if (this.fd !== null) { try { fs.closeSync(this.fd); } catch { /* closed */ } this.fd = null; }
  }
}

// ---------------------------------------------------------------- process groups

/** Is any process of this group alive? (A group is named by its leader's pid; detached children lead their own.) */
export function groupAlive(pgid: number): boolean {
  try { process.kill(-pgid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}

function signalGroup(pgid: number, sig: NodeJS.Signals) {
  try { process.kill(-pgid, sig); } catch { try { process.kill(pgid, sig); } catch { /* gone */ } }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** SIGTERM the group, wait up to graceMs for every member to go, then SIGKILL. */
export async function stopGroup(pgid: number, graceMs: number): Promise<'term' | 'kill' | 'gone'> {
  if (!groupAlive(pgid)) return 'gone';
  signalGroup(pgid, 'SIGTERM');
  const until = Date.now() + graceMs;
  while (Date.now() < until) {
    await sleep(100);
    if (!groupAlive(pgid)) return 'term';
  }
  signalGroup(pgid, 'SIGKILL');
  for (let i = 0; i < 20 && groupAlive(pgid); i++) await sleep(50);
  return 'kill';
}

/**
 * A process's identity beyond its pid: its start time (clock ticks after boot, /proc/<pid>/stat field 22), and
 * whether it leads its own group. null without /proc (macOS, Windows) or when the process is gone.
 * (Not the environment: redis-server, for one, writes its process title over it.)
 */
export function procIdentity(pid: number): { start: string; leader: boolean } | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { start: f[19], leader: Number(f[2]) === pid };
  } catch { return null; }
}

/**
 * Is the group recorded as {pid, start} still the one we started? With /proc: same start time and still leading its
 * group. Without /proc: a group led by that pid still exists (a reused pid leading a new group is unlikely).
 */
export function isOurService(pid: number, start: string | null | undefined): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (fs.existsSync('/proc/self/stat')) {
    const id = procIdentity(pid);
    return !!id && id.leader && !!start && id.start === start;
  }
  return groupAlive(pid);
}

/**
 * The watchdog: a separate tiny process. When its parent (Bot HQ) is gone, it stops the groups in state.json, each
 * with its own stopGraceMs (recorded there) between SIGTERM and SIGKILL.
 */
const WATCHDOG = String.raw`
const fs = require('node:fs');
const [stateFile, fallbackGrace] = process.argv.slice(1);
const parent = process.ppid;
const hasProc = fs.existsSync('/proc/self/stat');
const ours = (pid, start) => { try {
  if (!hasProc) { process.kill(-pid, 0); return true; }
  const st = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'); const f = st.slice(st.lastIndexOf(')') + 2).split(' ');
  return Number(f[2]) === pid && !!start && f[19] === start;
} catch { return false; } };
const kill = (pid, sig) => { try { process.kill(-pid, sig); } catch {} };
const groupAlive = (pid) => { try { process.kill(-pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
process.on('SIGTERM', () => process.exit(0));
const watch = setInterval(() => {
  if (process.ppid === parent) return;
  clearInterval(watch);
  let s = {}; try { s = JSON.parse(fs.readFileSync(stateFile, 'utf8')).services || {}; } catch {}
  const groups = Object.values(s).filter((v) => v && v.pid && ours(v.pid, v.procStart))
    .map((v) => ({ pid: v.pid, grace: Number(v.stopGraceMs) > 0 ? Number(v.stopGraceMs) : Number(fallbackGrace) || 5000 }));
  const start = Date.now();
  groups.forEach((g) => kill(g.pid, 'SIGTERM'));
  const tick = setInterval(() => {
    for (const g of groups) if (!g.done && (!groupAlive(g.pid) || Date.now() - start >= g.grace)) { g.done = true; kill(g.pid, 'SIGKILL'); }
    if (groups.every((g) => g.done)) { clearInterval(tick); process.exit(0); }
  }, 100);
}, 1000);
`;

// ---------------------------------------------------------------- the supervisor

export interface SupervisorOptions {
  /** Logs and state.json. */
  dir: string;
  /** First restart delay; doubles per quick crash in a row. */
  restartMinMs?: number;
  restartMaxMs?: number;
  /** Uptime after which a crash counts as the first again. */
  stableMs?: number;
  logMaxBytes?: number;
  /** Start the parent-death watchdog process (off in most tests). */
  watchdog?: boolean;
  /** Base environment for children (default process.env). */
  env?: Env;
  log?: (msg: string) => void;
}

interface Runtime {
  def: ServiceDef;
  state: ServiceState;
  since: number;
  child: ChildProcess | null;
  pid: number | null;
  /** Start time of pid (procIdentity), so a later run can tell it is still ours. */
  procStart: string | null;
  startedAt: number | null;
  starts: number;
  restarts: number;
  crashStreak: number;
  lastExit: ServiceStatus['lastExit'];
  lastReason: string | null;
  /** Set when we are the ones stopping it: the reason to log, and whether to start it again. */
  stopping: { reason: string; restart: boolean; immediate: boolean } | null;
  /** Uptime of the run being stopped (for the backoff). */
  stoppedUptime: number;
  killing: Promise<void> | null;
  nextStartAt: number | null;
  startTimer: NodeJS.Timeout | null;
  healthTimer: NodeJS.Timeout | null;
  health: { ok: boolean | null; at: number | null; error: string | null; failures: number };
  checking: boolean;
  log: ServiceLog | null;
  exited: Promise<void> | null;
}

const BASE_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TZ', 'NODE_ENV', 'TMPDIR', 'SHELL'];

export class Supervisor extends EventEmitter {
  readonly dir: string;
  readonly stateFile: string;
  private rts = new Map<string, Runtime>();
  private events: ServiceEvent[] = [];
  private running = false;
  private watchdogPid: number | null = null;
  private o: Required<Omit<SupervisorOptions, 'env' | 'log'>> & { env: Env; log: (m: string) => void };

  constructor(defs: ServiceDef[], opts: SupervisorOptions) {
    super();
    this.o = {
      dir: opts.dir,
      restartMinMs: opts.restartMinMs ?? 1000,
      restartMaxMs: opts.restartMaxMs ?? 30_000,
      stableMs: opts.stableMs ?? 60_000,
      logMaxBytes: opts.logMaxBytes ?? 5 * 1024 * 1024,
      watchdog: opts.watchdog ?? false,
      env: opts.env ?? process.env,
      log: opts.log ?? ((m) => console.log(m)),
    };
    this.dir = opts.dir;
    this.stateFile = path.join(this.dir, 'state.json');
    for (const def of defs) {
      this.rts.set(def.name, {
        def, state: def.cmd ? 'stopped' : 'unknown', since: Date.now(), child: null, pid: null, procStart: null, startedAt: null,
        starts: 0, restarts: 0, crashStreak: 0, lastExit: null, lastReason: null, stopping: null, stoppedUptime: 0, killing: null, nextStartAt: null,
        startTimer: null, healthTimer: null, health: { ok: null, at: null, error: null, failures: 0 }, checking: false,
        log: def.cmd ? new ServiceLog(path.join(this.dir, `${def.name}.log`), this.o.logMaxBytes) : null, exited: null,
      });
    }
  }

  get size() { return this.rts.size; }

  /** Reap leftovers of an earlier run, start every managed service and every health loop. */
  async start(): Promise<void> {
    if (this.running) return;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    await this.reapLeftovers();
    this.running = true;
    if (this.o.watchdog) this.startWatchdog();
    for (const rt of this.rts.values()) {
      if (rt.def.cmd) this.spawn(rt);
      if (rt.def.health) this.scheduleHealth(rt, 0);
    }
    this.save();
  }

  /** Stop every managed service (SIGTERM, then SIGKILL after its grace) and every timer. */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    const waits: Promise<unknown>[] = [];
    for (const rt of this.rts.values()) {
      if (rt.startTimer) clearTimeout(rt.startTimer);
      if (rt.healthTimer) clearTimeout(rt.healthTimer);
      rt.startTimer = rt.healthTimer = null;
      rt.nextStartAt = null;
      if (rt.pid) {
        rt.stopping = { reason: 'Bot HQ is stopping', restart: false, immediate: false };
        waits.push(this.killRt(rt));
      } else if (rt.killing) waits.push(rt.killing); // a restart already on its way down
      else if (rt.def.cmd) this.setState(rt, 'stopped');
    }
    await Promise.all(waits);
    if (this.watchdogPid) { try { process.kill(this.watchdogPid, 'SIGTERM'); } catch { /* gone */ } this.watchdogPid = null; }
    for (const rt of this.rts.values()) rt.log?.close();
    this.save();
  }

  /** Restart one managed service now (the owner's button). */
  async restart(name: string, reason = 'restarted by the owner'): Promise<boolean> {
    const rt = this.rts.get(name);
    if (!rt || !rt.def.cmd || !this.running) return false;
    rt.crashStreak = 0;
    if (rt.killing) {
      // Already on its way down (a health restart draining the group): start it at once when that is done, never
      // alongside it. The kill in flight reads rt.stopping only once every process of the old group is gone.
      rt.stopping = { reason, restart: true, immediate: true };
      await rt.killing;
    } else if (rt.pid) {
      rt.stopping = { reason, restart: true, immediate: true };
      await this.killRt(rt);
    } else {
      if (rt.startTimer) clearTimeout(rt.startTimer);
      rt.lastReason = reason;
      this.spawn(rt);
    }
    return true;
  }

  status(): ServiceStatus[] {
    return [...this.rts.values()].map((rt) => ({
      name: rt.def.name,
      label: rt.def.label,
      managed: !!rt.def.cmd,
      state: rt.state,
      pid: rt.pid,
      since: rt.since,
      startedAt: rt.startedAt,
      starts: rt.starts,
      restarts: rt.restarts,
      lastExit: rt.lastExit,
      lastReason: rt.lastReason,
      nextStartAt: rt.nextStartAt,
      health: rt.def.health ? { kind: rt.def.health.kind, target: rt.def.health.target, ...rt.health } : null,
      log: rt.log?.file ?? null,
    }));
  }

  /** Newest first. */
  recentEvents(limit = 20): ServiceEvent[] { return this.events.slice(-limit).reverse(); }

  /** One combined health answer (LC-04): ok when every service is up. */
  healthSummary(): { ok: boolean; services: { name: string; ok: boolean; state: ServiceState }[] } {
    const services = this.status().map((s) => ({ name: s.name, ok: s.state === 'up', state: s.state }));
    return { ok: services.every((s) => s.ok), services };
  }

  // ---------------------------------------------------------------- internals

  private event(rt: Runtime, kind: ServiceEvent['kind'], detail: string) {
    const ev: ServiceEvent = { at: Date.now(), service: rt.def.name, label: rt.def.label, kind, detail };
    this.events.push(ev);
    if (this.events.length > 100) this.events.splice(0, this.events.length - 100);
    this.o.log(`[services] ${rt.def.name}: ${kind}${detail ? ` (${detail})` : ''}`);
    this.emit('event', ev);
  }

  private setState(rt: Runtime, s: ServiceState) {
    if (rt.state === s) return;
    rt.state = s;
    rt.since = Date.now();
    this.save();
    this.emit('change', this.status());
  }

  private childEnv(def: ServiceDef): Record<string, string> {
    const base = this.o.env;
    const out: Record<string, string> = {};
    if (def.inheritEnv) { for (const [k, v] of Object.entries(base)) if (v !== undefined) out[k] = v; }
    else for (const k of BASE_ENV) if (base[k] !== undefined) out[k] = base[k]!;
    for (const f of def.envFiles) Object.assign(out, readEnvFile(f));
    Object.assign(out, def.env);
    out.BOTHQ_SERVICE = def.name;
    return out;
  }

  private spawn(rt: Runtime) {
    if (!this.running || !rt.def.cmd) return;
    rt.startTimer = null;
    rt.nextStartAt = null;
    rt.health.failures = 0;
    rt.health.ok = null;
    let env: Record<string, string>;
    try { env = this.childEnv(rt.def); } catch (err: any) {
      // An env file that cannot be read is a crash like any other: retry with backoff, say why.
      this.crashed(rt, `could not read an env file: ${err?.message ?? err}`);
      return;
    }
    const log = rt.log!;
    log.write(`\n--- ${new Date().toISOString()} starting: ${[rt.def.cmd, ...rt.def.args].join(' ')}${rt.lastReason ? ` (${rt.lastReason})` : ''}\n`);
    let child: ChildProcess;
    try {
      child = spawn(rt.def.cmd, rt.def.args, { cwd: rt.def.cwd ?? undefined, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err: any) { this.crashed(rt, `could not start: ${err?.message ?? err}`); return; }
    rt.child = child;
    rt.pid = child.pid ?? null;
    rt.procStart = rt.pid ? procIdentity(rt.pid)?.start ?? null : null;
    rt.startedAt = Date.now();
    rt.starts++;
    child.stdout?.on('data', (d) => log.write(d));
    child.stderr?.on('data', (d) => log.write(d));
    let resolveExit!: () => void;
    rt.exited = new Promise<void>((r) => { resolveExit = r; });
    let finished = false;
    const finish = (code: number | null, signal: string | null, error?: string) => {
      if (finished) return;
      finished = true;
      resolveExit();
      this.onExit(rt, child, code, signal, error);
    };
    child.once('error', (err) => { if (!rt.pid || !groupAlive(rt.pid)) finish(null, null, `could not run ${rt.def.cmd}: ${err.message}`); });
    child.once('exit', (code, signal) => finish(code, signal));
    if (!rt.pid) return; // 'error' follows (e.g. ENOENT)
    this.event(rt, 'started', `pid ${rt.pid}`);
    this.setState(rt, rt.def.health ? 'starting' : 'up');
    if (rt.def.health) this.scheduleHealth(rt, 0);
  }

  private onExit(rt: Runtime, child: ChildProcess, code: number | null, signal: string | null, error?: string) {
    if (rt.child !== child) return;
    const pgid = rt.pid;
    rt.child = null;
    rt.pid = null;
    const uptime = rt.startedAt ? Date.now() - rt.startedAt : 0;
    rt.startedAt = null;
    rt.lastExit = { code, signal, at: Date.now() };
    rt.log?.write(`--- ${new Date().toISOString()} exited: ${error ?? (signal ? `signal ${signal}` : `code ${code}`)}\n`);
    // We are stopping it: killRt gives the rest of the group its grace period, then stops or restarts it.
    if (rt.stopping) {
      rt.stoppedUptime = uptime;
      this.setState(rt, rt.stopping.restart && this.running ? 'restarting' : 'stopped');
      return;
    }
    // The leader is gone; anything left in its group (a server npm started) would hold the port. Clear it out.
    if (pgid && groupAlive(pgid)) signalGroup(pgid, 'SIGKILL');
    const why = error ?? (signal ? `killed by ${signal}` : `exited with code ${code}`);
    this.event(rt, 'exited', why);
    if (!this.running) { this.setState(rt, 'stopped'); return; }
    rt.lastReason = why;
    this.scheduleStart(rt, this.backoff(rt, uptime), why);
  }

  /** A start that failed before a process existed. */
  private crashed(rt: Runtime, why: string) {
    rt.lastReason = why;
    rt.log?.write(`--- ${new Date().toISOString()} ${why}\n`);
    this.event(rt, 'exited', why);
    this.scheduleStart(rt, this.backoff(rt, 0), why);
  }

  /** 1 s, 2 s, 4 s ... up to the cap for quick crashes in a row; a run longer than stableMs starts the count again. */
  private backoff(rt: Runtime, uptime: number): number {
    if (uptime >= this.o.stableMs) rt.crashStreak = 0;
    rt.crashStreak++;
    return Math.min(this.o.restartMinMs * 2 ** (rt.crashStreak - 1), this.o.restartMaxMs);
  }

  private scheduleStart(rt: Runtime, delay: number, why: string) {
    if (!this.running) return;
    rt.restarts++;
    rt.nextStartAt = Date.now() + delay;
    this.event(rt, 'restarting', `in ${Math.round(delay / 100) / 10} s: ${why}`);
    this.setState(rt, 'restarting');
    if (rt.startTimer) clearTimeout(rt.startTimer);
    rt.startTimer = setTimeout(() => this.spawn(rt), delay);
    rt.startTimer.unref();
  }

  /** Stop the running group (rt.stopping says why and what next), wait for all of it, then stop or restart. */
  private killRt(rt: Runtime): Promise<void> {
    const p = this.killGroup(rt).finally(() => { if (rt.killing === p) rt.killing = null; });
    rt.killing = p;
    return p;
  }

  private async killGroup(rt: Runtime) {
    const pgid = rt.pid;
    const exited = rt.exited;
    if (!pgid) return;
    await stopGroup(pgid, rt.def.stopGraceMs);
    await exited;
    const stopping = rt.stopping;
    rt.stopping = null;
    if (!stopping) return;
    rt.lastReason = stopping.reason;
    if (!stopping.restart || !this.running) {
      this.event(rt, 'stopped', stopping.reason);
      this.setState(rt, 'stopped');
      return;
    }
    this.event(rt, 'exited', stopping.reason);
    this.scheduleStart(rt, stopping.immediate ? 0 : this.backoff(rt, rt.stoppedUptime), stopping.reason);
  }

  /** Stop a managed service because its health failed; it starts again after the backoff. */
  private healthRestart(rt: Runtime, why: string) {
    if (!rt.pid || rt.stopping) return;
    // killRt schedules the start with the usual backoff once the whole group is gone.
    rt.stopping = { reason: why, restart: true, immediate: false };
    void this.killRt(rt);
  }

  private scheduleHealth(rt: Runtime, delay: number) {
    if (!rt.def.health || !this.running) return;
    if (rt.healthTimer) clearTimeout(rt.healthTimer);
    rt.healthTimer = setTimeout(() => void this.runHealth(rt), delay);
    rt.healthTimer.unref();
  }

  private async runHealth(rt: Runtime) {
    rt.healthTimer = null;
    const h = rt.def.health!;
    if (!this.running || rt.checking) return;
    const managed = !!rt.def.cmd;
    // Nothing to check while a managed service is not running; spawn() starts the loop again.
    if (managed && !rt.pid) return;
    rt.checking = true;
    let error: string | null = null;
    try { await checkHealth(h); } catch (err: any) { error = String(err?.message ?? err); }
    rt.checking = false;
    if (!this.running) return;
    if (managed && (!rt.pid || rt.stopping)) return;
    rt.health.at = Date.now();
    rt.health.ok = !error;
    rt.health.error = error;
    if (!error) {
      rt.health.failures = 0;
      if (rt.state !== 'up') {
        this.event(rt, 'up', managed ? `healthy after ${Math.round((Date.now() - (rt.startedAt ?? Date.now())) / 100) / 10} s` : `${h.kind} ${h.target}`);
        this.setState(rt, 'up');
      }
    } else if (managed && rt.state === 'starting') {
      if (Date.now() - (rt.startedAt ?? 0) > h.startupMs) {
        this.event(rt, 'unhealthy', `not healthy within ${h.startupMs / 1000} s: ${error}`);
        this.healthRestart(rt, `not healthy within ${h.startupMs / 1000} s (${error})`);
        return;
      }
    } else {
      rt.health.failures++;
      if (managed) {
        if (rt.state !== 'unhealthy') { this.event(rt, 'unhealthy', error); this.setState(rt, 'unhealthy'); }
        if (rt.health.failures >= h.failures) {
          this.healthRestart(rt, `health check failed ${rt.health.failures} times (${error})`);
          return;
        }
      } else if (rt.state !== 'down') {
        this.event(rt, 'down', error);
        this.setState(rt, 'down');
      }
    }
    this.save();
    const starting = managed && rt.state === 'starting';
    this.scheduleHealth(rt, starting ? Math.min(500, h.everyMs) : h.everyMs);
  }

  private startWatchdog() {
    try {
      const w = spawn(process.execPath, ['-e', WATCHDOG, this.stateFile, '5000'], {
        detached: true, stdio: 'ignore', env: { PATH: process.env.PATH ?? '' },
      });
      w.on('error', () => {});
      w.unref();
      this.watchdogPid = w.pid ?? null;
    } catch (err: any) { this.o.log(`[services] watchdog not started: ${err?.message ?? err}`); }
  }

  /** Groups an earlier run started and never stopped (it was killed): stop them before starting new ones. */
  private async reapLeftovers() {
    let old: any;
    try { old = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')); } catch { return; }
    const owner = Number(old?.supervisorPid);
    const live = Object.entries<any>(old?.services ?? {}).filter(([, s]) => isOurService(Number(s?.pid), s?.procStart));
    // Another Bot HQ that is still running owns these: never take them over (or start a second copy on its ports).
    if (Number.isInteger(owner) && owner !== process.pid && live.length && pidAlive(owner)) {
      throw new SupervisorBusyError(`another Bot HQ (pid ${owner}) is running the services in ${this.dir}`);
    }
    const waits: Promise<unknown>[] = [];
    for (const [name, s] of Object.entries<any>(old?.services ?? {})) {
      const pid = Number(s?.pid);
      if (!isOurService(pid, s?.procStart)) continue;
      this.o.log(`[services] ${name}: stopping pid ${pid} left over from an earlier run`);
      waits.push(stopGroup(pid, Number(s?.stopGraceMs) > 0 ? Number(s.stopGraceMs) : 3000));
    }
    await Promise.all(waits);
  }

  private save() {
    const services: Record<string, unknown> = {};
    for (const s of this.status()) {
      const rt = this.rts.get(s.name)!;
      services[s.name] = { pid: s.pid, procStart: s.pid ? rt.procStart : null, stopGraceMs: rt.def.stopGraceMs, state: s.state, since: s.since, starts: s.starts, restarts: s.restarts, lastExit: s.lastExit, lastReason: s.lastReason, health: s.health && { ok: s.health.ok, at: s.health.at, error: s.health.error } };
    }
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ supervisorPid: process.pid, updatedAt: Date.now(), services }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.stateFile);
    } catch { /* best effort */ }
  }
}
