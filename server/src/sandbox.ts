import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The sandbox a bot of an account that does not own the computer runs in (scripts/bot-jail.py does the work).
 *
 * Its processes run as an unprivileged uid of that account's own, and see only the paths named here: the system's
 * programs and libraries read-only, the Hermes install read-only, and their own home, Library folder and the account's
 * sign-in folders writable. /root, Bot HQ's folder (its .env, grokbot.db, other bots' homes), /opt and the rest of the
 * workspace are not there at all.
 *
 * It has a network of its own with nothing on it but loopback (JailSpec.net). What it may reach is forwarded in by
 * bot-jail.py: its own paths of Bot HQ (its MCP and its free-model relay, nothing else of Bot HQ's API), its own
 * screen's Chrome, and the internet through a proxy that refuses every private address. Zo's local services
 * (Postgres, Supabase, 9router, other bots' Chromes and gateways) are not there.
 */

/** Where an account's sandbox uids start. Above any login user, so no file on the computer already belongs to one. */
export const SANDBOX_UID_BASE = 200_000;
const SANDBOX_UID_SPAN = 1 << 24;

/** The account's uid (and gid): the same for all its bots, so they can share its sign-in folders. */
export function sandboxUid(userId: string): number {
  const h = crypto.createHash('sha256').update(`bot-hq-sandbox:${userId}`).digest();
  return SANDBOX_UID_BASE + (h.readUIntBE(0, 3) % SANDBOX_UID_SPAN);
}

/** What bot-jail.py is given (see its docstring). Paths only: nothing secret goes on the command line. */
export interface JailSpec {
  uid: number;
  gid: number;
  /** The sandbox user's name, added to the jail's /etc/passwd and /etc/group. */
  user?: string;
  /** An empty folder the sandbox's root is built on, privately (nothing is mounted where the computer can see it). */
  root: string;
  ro: string[];
  rw: string[];
  hide: string[];
  symlinks: Record<string, string>;
  tmpShared: string[];
  /** Root-only files inside a read-only path, shown as readable copies (the host's file is left as it is). */
  copies: string[];
  /**
   * Folders inside the private /tmp, each showing a host folder read-only: its screen's X socket folder at
   * /tmp/.X11-unix (connecting to a socket needs no write access; replacing it with a fake X server would).
   */
  tmpBinds?: Record<string, string>;
  /** The same, writable: only the X server's own jail, which makes the socket. */
  tmpBindsRw?: Record<string, string>;
  cwd: string;
  /** A network of its own (see JailNet). Without it the jail shares the computer's network. */
  net?: JailNet;
}

/** A port inside the jail that leads to `to` on the computer. With `paths`, only HTTP requests for those paths pass. */
export interface JailOut { port: number; to: string; paths?: string[] }

/**
 * The jail's own network. `out`: ports inside that lead out (see JailOut). `in`: ports of the computer's 127.0.0.1
 * that lead to the same port inside (its gateway, its Chrome's DevTools), reachable from the computer only: other
 * jails have networks of their own. `proxy`: an HTTP proxy inside, to public addresses only (`blocked` refuses more).
 */
export interface JailNet { out: JailOut[]; in: number[]; proxy?: number; blocked?: string[] }

/** The proxy's port inside every jail (HTTP_PROXY and HTTPS_PROXY point there). */
export const JAIL_PROXY_PORT = 3128;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export interface BotNetInput {
  /** Bot HQ's URL as bots are given it (MCP_BASE_URL). */
  hqUrl: string;
  /** Path prefixes of Bot HQ it may use, below the URL's own path (its MCP, its free-model relay). */
  hqPaths: string[];
  /** Its screen's Chrome DevTools port, when it drives one. */
  cdpPort?: number | null;
  /** Ports it serves to the computer (see JailNet.in). */
  publish?: number[];
  /** More ports of the computer's 127.0.0.1 it may reach as they are (the screen's home page). */
  local?: number[];
  blocked?: string[];
}

/**
 * The network of a bot's jail. Bot HQ on this computer is reached through a filter that passes only the bot's own
 * paths; a Bot HQ elsewhere (a public URL) goes through the proxy like the rest of the internet.
 */
export function botNet(i: BotNetInput): JailNet {
  const out: JailOut[] = [];
  let u: URL | null = null;
  try { u = new URL(i.hqUrl); } catch { /* not a URL: nothing to forward */ }
  if (u && u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname)) {
    const port = Number(u.port || 80);
    const base = u.pathname.replace(/\/+$/, '');
    out.push({ port, to: `127.0.0.1:${port}`, paths: [...new Set(i.hqPaths.map((p) => `${base}${p}`))] });
  }
  const taken = new Set(out.map((o) => o.port));
  for (const port of [...(i.cdpPort ? [i.cdpPort] : []), ...(i.local ?? [])]) {
    if (taken.has(port)) continue;
    taken.add(port);
    out.push({ port, to: `127.0.0.1:${port}` });
  }
  return { out, in: [...new Set(i.publish ?? [])].filter((p) => !taken.has(p)), proxy: JAIL_PROXY_PORT, blocked: i.blocked ?? [] };
}

/** The paths of Bot HQ a bot uses: its MCP (Macro included, below it) and its free-model relay. */
export const botHqPaths = (botId: string) => [`/mcp/${botId}`, `/api/free-llm/${botId}/`];

/**
 * Where a sandboxed screen's X server keeps its socket. The computer reaches it through a link at /tmp/.X11-unix/X<n>;
 * the account's own jails see this folder as their /tmp/.X11-unix, and so no other screen's socket.
 */
export const X_SOCKET_BASE = '/run/bot-x';
export const xSocketDir = (display: number) => `${X_SOCKET_BASE}/${display}`;

/**
 * The jail an outside account's X server (and its window manager) runs in: the system read-only, nothing else of the
 * computer's files, no network but loopback. Its socket goes to its own folder, which the computer reaches through a
 * link and the account's other jails see read-only.
 */
export function displayJailSpec(userId: string, display: number, extraRo: string[] = [], fsx: FsLike = realFs): JailSpec {
  const uid = sandboxUid(userId);
  const { ro, symlinks } = systemView(fsx);
  for (const p of extraRo) if (path.isAbsolute(p) && fsx.exists(p)) ro.push(p);
  return {
    uid, gid: uid, user: 'bot', root: '/mnt', ro: [...new Set(ro)], rw: [], hide: [...DEFAULT_HIDE], symlinks, tmpShared: [],
    tmpBindsRw: { '/tmp/.X11-unix': xSocketDir(display) }, copies: [], cwd: '/', net: { out: [], in: [] },
  };
}

/** The X socket folder of display ":N" when that screen runs sandboxed (the folder exists), else null. */
export function jailXDir(display: string, fsx: FsLike = realFs): string | null {
  const m = /^:(\d+)$/.exec(display);
  if (!m) return null;
  const d = xSocketDir(Number(m[1]));
  return fsx.exists(d) && !fsx.readlink(d) ? d : null;
}

/** The port of an http URL on this computer's loopback, else null (a Chrome elsewhere is reached through the proxy). */
export function loopbackPort(url: string | null | undefined): number | null {
  try {
    const u = new URL(url ?? '');
    if (u.protocol !== 'http:' || !LOOPBACK_HOSTS.has(u.hostname)) return null;
    return Number(u.port || 80);
  } catch { return null; }
}

/**
 * Folders inside /etc that hold other services' settings (Zo's supervisord configs carry their environment, keys
 * included, and some copies are world-readable). Always hidden; SANDBOX_HIDE adds more.
 */
export const DEFAULT_HIDE = ['/etc/zo', '/etc/supervisor', '/etc/supervisord.d', '/etc/ssh', '/etc/ssl/private'];

const SYSTEM_DIRS = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/etc'];

export interface FsLike {
  exists(p: string): boolean;
  /** The link's target when `p` is a symlink, else null. */
  readlink(p: string): string | null;
}

export const realFs: FsLike = {
  exists: (p) => fs.existsSync(p),
  readlink: (p) => { try { return fs.lstatSync(p).isSymbolicLink() ? fs.readlinkSync(p) : null; } catch { return null; } },
};

const within = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith('/') ? dir : `${dir}/`);

export interface EngineJailInput {
  userId: string;
  /** The bot's Hermes home (HERMES_HOME). Writable. */
  home: string;
  /** Its working folder (its Library). Writable. */
  cwd: string;
  /** The account's sign-in folders and files its home links to. Writable. */
  accountPaths: string[];
  /** Programs it runs, and folders they need, read-only (the Hermes install). */
  programs: string[];
  /** PATH as the bot gets it: its folders are made visible read-only, except those in `privateRoots`. */
  pathEnv: string;
  /** Folders nothing of which is shown through PATH (the computer's HOME, the workspace). */
  privateRoots: string[];
  /** Whether it drives a screen: the X server's socket folder is shared. */
  display: boolean;
  /** Its screen's own X socket folder (xSocketDir), shown as /tmp/.X11-unix instead of the computer's. */
  xDir?: string | null;
  net?: JailNet;
  /** Root-only files the programs read (see JailSpec.copies). Only metadata: never a file holding a key. */
  copies?: string[];
  extraRo?: string[];
  extraHide?: string[];
}

/** The system's programs and libraries, read-only; a merged /usr's links (/bin -> usr/bin) recreated as links. */
function systemView(fsx: FsLike): { ro: string[]; symlinks: Record<string, string> } {
  const ro: string[] = [];
  const symlinks: Record<string, string> = {};
  for (const d of SYSTEM_DIRS) {
    if (!fsx.exists(d)) continue;
    const to = fsx.readlink(d);
    if (to) symlinks[d] = to;
    else ro.push(d);
  }
  return { ro, symlinks };
}

/** The sandbox for a managed Hermes engine of an outside account. Pure apart from `fsx`. */
export function engineJailSpec(i: EngineJailInput, fsx: FsLike = realFs): JailSpec {
  const uid = sandboxUid(i.userId);
  const { ro, symlinks } = systemView(fsx);
  const writable = [i.home, i.cwd, ...i.accountPaths];
  for (const p of i.programs) if (fsx.exists(p)) ro.push(p);
  for (const d of i.pathEnv.split(':')) {
    if (!d || !path.isAbsolute(d) || !fsx.exists(d)) continue;
    if (SYSTEM_DIRS.some((s) => within(d, s)) || i.privateRoots.some((r) => within(d, r))) continue;
    ro.push(d);
  }
  for (const p of i.extraRo ?? []) if (path.isAbsolute(p) && fsx.exists(p)) ro.push(p);
  return {
    uid,
    gid: uid,
    user: 'bot',
    root: '/mnt',
    ro: [...new Set(ro)].filter((p) => !writable.includes(p)),
    rw: [...new Set(writable.filter((p) => fsx.exists(p)))],
    hide: [...new Set([...DEFAULT_HIDE, ...(i.extraHide ?? [])])],
    symlinks,
    tmpShared: i.display && !i.xDir ? ['/tmp/.X11-unix'] : [],
    ...(i.display && i.xDir ? { tmpBinds: { '/tmp/.X11-unix': i.xDir } } : {}),
    copies: (i.copies ?? []).filter((p) => path.isAbsolute(p) && fsx.exists(p) && ro.some((r) => within(p, r))),
    cwd: i.cwd,
    ...(i.net ? { net: i.net } : {}),
  };
}

export const JAIL_SCRIPT = fileURLToPath(new URL('../scripts/bot-jail.py', import.meta.url));

/** The command that runs `argv` inside the sandbox. */
export function jailCommand(spec: JailSpec, argv: string[], python = 'python3', script = JAIL_SCRIPT): { command: string; args: string[] } {
  if (!argv.length) throw new Error('no program to run');
  return { command: python, args: ['-I', script, JSON.stringify(spec), '--', ...argv] };
}

export type SandboxState = 'on' | 'off' | 'unavailable';

/**
 * Whether outside accounts' engines run sandboxed. SANDBOX_OUTSIDE_BOTS=0 turns it off; otherwise it is on wherever
 * it can be (Linux, Bot HQ running as root). Elsewhere (a laptop) the engine already runs as the user running Bot HQ.
 */
export function sandboxState(flag = process.env.SANDBOX_OUTSIDE_BOTS, platform = process.platform, uid = process.getuid?.() ?? -1): SandboxState {
  if (flag === '0' || flag === 'false' || flag === 'off') return 'off';
  return platform === 'linux' && uid === 0 ? 'on' : 'unavailable';
}

/**
 * Visit every entry under `root` (links are never followed), several at a time and asynchronously: a bot's home holds
 * tens of thousands of files, and walking it with synchronous calls stalled the whole server. `visit` says whether to
 * go into a folder.
 */
async function walkTree(root: string, visit: (p: string, st: fs.Stats) => Promise<boolean>, workers = 16): Promise<void> {
  const queue = [root];
  let busy = 0;
  let failure: unknown = null;
  await new Promise<void>((resolve) => {
    const next = () => {
      if (failure !== null || (!queue.length && !busy)) { resolve(); return; }
      while (busy < workers && queue.length) {
        const p = queue.pop()!;
        busy++;
        (async () => {
          let st: fs.Stats;
          try { st = await fs.promises.lstat(p); } catch { return; }
          if (!(await visit(p, st)) || !st.isDirectory() || st.isSymbolicLink()) return;
          let names: string[] = [];
          try { names = await fs.promises.readdir(p); } catch { return; }
          for (const name of names) queue.push(path.join(p, name));
        })().catch((e) => { failure = e; }).finally(() => { busy--; next(); });
      }
    };
    next();
  });
  if (failure !== null) throw failure;
}

/**
 * Give a tree to the sandbox's uid: every entry under it, however deep, links re-owned and never followed.
 *
 * Done by GNU `chown -R -P -h`, not a walk of our own: the bot (or another of its account's jails) may be running while
 * this happens, and a walk by path could have a folder swapped for a link to /root between reading it and changing what
 * is in it, so that root would hand over a file outside the home. coreutils walks relative to open folder handles and
 * never follows a link, so that swap leads nowhere. Files that vanish while it runs are not a failure.
 */
export async function chownTree(root: string, uid: number, gid: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFile('chown', ['-R', '-P', '-h', '--', `${uid}:${gid}`, root], { timeout: 10 * 60_000, maxBuffer: 16 << 20 }, (err, _out, stderr) => {
      if (!err) return resolve();
      const real = String(stderr).split('\n').filter((l) => l.trim() && !/No such file or directory/.test(l));
      if (!real.length && typeof err.code === 'number') return resolve();
      reject(new Error(`could not give ${root} to uid ${uid}: ${(real[0] ?? err.message).trim()}`));
    });
  });
}

/**
 * Remove every symlink under `root` that leads outside `allowed`. Run while the bot is stopped, before Bot HQ (as root)
 * writes into a home the bot owns: otherwise the bot could swap a file Bot HQ writes, or reads back to its account,
 * for a link to /root/.zo_secrets or Bot HQ's .env. Links within its own paths (its sign-ins, Hermes' own) stay.
 * Folders in `skip` are not looked into: only ones Bot HQ never reads or writes in (Hermes' Python environment).
 */
export async function removeEscapingLinks(root: string, allowed: string[], skip: string[] = []): Promise<string[]> {
  const removed: string[] = [];
  const ok = await Promise.all(allowed.map((a) => fs.promises.realpath(a).catch(() => path.resolve(a))));
  const skipped = new Set(skip.map((p) => path.resolve(p)));
  await walkTree(root, async (p, st) => {
    if (st.isSymbolicLink()) {
      const to = path.resolve(path.dirname(p), await fs.promises.readlink(p));
      // Resolve what exists of the target, so a chain of links is judged by where it ends.
      const real = await fs.promises.realpath(to).catch(() => to); // dangling: judged by its text
      if (!ok.some((a) => within(real, a))) {
        await fs.promises.unlink(p);
        removed.push(p);
      }
      return false;
    }
    return !skipped.has(path.resolve(p));
  });
  return removed;
}

/**
 * Read a file inside a folder a sandboxed bot owns, only if it really is inside (no link leads out of it). For Bot HQ
 * code that reads a bot's files back to its account (its memories).
 */
export function insideReal(dir: string, file: string): boolean {
  try {
    const d = fs.realpathSync(dir);
    const f = fs.realpathSync(file);
    return within(f, d) && f !== d;
  } catch { return false; }
}

/**
 * Hermes' install keeps two root-only files of version metadata (which commit, how it updates). Without them a fresh
 * home cannot set up its own Python environment ("No module named ruamel"), so the sandbox shows readable copies.
 */
export function hermesInstallCopies(hermesHome: string, installDirs: string[] = []): string[] {
  const agents = [...new Set([path.posix.join(hermesHome, 'hermes-agent'), ...installDirs])];
  return agents.flatMap((agent) => ['install-stamp.json', '.hermes-bootstrap-complete'].map((f) => path.posix.join(agent, f)));
}

/** What hermesInstallDirs reads of the disk. */
export interface InstallFs {
  /** The path with every link resolved, or null when it does not exist. */
  realpath(p: string): string | null;
  /** The start of a file's text, or null when it cannot be read. */
  head(p: string): string | null;
  exists(p: string): boolean;
}

export const realInstallFs: InstallFs = {
  realpath: (p) => { try { return fs.realpathSync(p); } catch { return null; } },
  head: (p) => {
    try {
      const fd = fs.openSync(p, 'r');
      try { const b = Buffer.alloc(4096); return b.toString('utf8', 0, fs.readSync(fd, b, 0, b.length, 0)); } finally { fs.closeSync(fd); }
    } catch { return null; }
  },
  exists: (p) => fs.existsSync(p),
};

/**
 * Where the Hermes program really lives, and the Python it runs on, for the sandbox to show read-only. The installer
 * puts Hermes in ~/.hermes/hermes-agent with a virtualenv on a uv-managed Python (~/.local/share/uv/python), and
 * HERMES_BIN is often a one-line launcher (`exec …/hermes "$@"`). When the bots' Hermes home is elsewhere (DATA_DIR),
 * neither is under HERMES_HOME_PRIMARY, and a sandboxed bot fails with "exec: …/hermes: not found".
 * Follows HERMES_BIN through links and such a launcher to its virtualenv, then reads the virtualenv's pyvenv.cfg.
 * Folders of the system (/usr and the like) are left out: the sandbox shows them already.
 */
export function hermesInstallDirs(hermesBin: string, fsx: InstallFs = realInstallFs): string[] {
  if (!path.posix.isAbsolute(hermesBin)) return [];
  let bin = fsx.realpath(hermesBin);
  if (!bin) return [];
  const text = fsx.head(bin) ?? '';
  const exec = text.startsWith('#!') ? /^\s*exec\s+["']?(\/[^\s"']+)["']?/m.exec(text) : null;
  if (exec) bin = fsx.realpath(exec[1]) ?? bin;
  const out: string[] = [];
  let venv: string | null = null;
  for (let d = path.posix.dirname(bin), i = 0; i < 4 && d !== '/'; d = path.posix.dirname(d), i++) {
    if (fsx.exists(path.posix.join(d, 'pyvenv.cfg'))) { venv = d; break; }
  }
  if (venv) {
    const parent = path.posix.dirname(venv);
    // A virtualenv inside a source checkout (hermes-agent/.hermes): the checkout holds the code it runs.
    const checkout = ['pyproject.toml', 'setup.py'].some((f) => fsx.exists(path.posix.join(parent, f)));
    out.push(checkout ? parent : venv);
    const home = /^\s*home\s*=\s*(\S.*?)\s*$/m.exec(fsx.head(path.posix.join(venv, 'pyvenv.cfg')) ?? '')?.[1];
    if (home && path.posix.isAbsolute(home)) {
      // home is the Python's bin folder. The sandbox binds a link as the folder it leads to, so a Python whose folder is
      // a link to a sibling (uv: cpython-3.14-… -> cpython-3.14.10-…) is shown by the folder holding both, where the
      // link the virtualenv's python points through still works.
      const root = path.posix.dirname(home);
      const real = fsx.realpath(root);
      if (real && real !== root && path.posix.dirname(real) === path.posix.dirname(root)) out.push(path.posix.dirname(root));
      else out.push(real ?? root);
    }
  } else if (exec) {
    // A launcher pointing at a program outside a virtualenv: show that program itself, not its whole folder.
    out.push(bin);
  }
  return [...new Set(out)].filter((p) => p !== '/' && !SYSTEM_DIRS.some((s) => within(p, s)));
}

/**
 * The path to start Hermes by inside a jail. The jail binds a link as the file it leads to (bot-jail.py), so a
 * HERMES_BIN that is itself a link (~/.local/bin/hermes -> …) does not exist there under its own name: the jail
 * shows, and starts, the file it resolves to. A bare name (found on PATH) is left as it is.
 */
export function jailHermesBin(hermesBin: string, fsx: InstallFs = realInstallFs): string {
  return path.posix.isAbsolute(hermesBin) ? fsx.realpath(hermesBin) ?? hermesBin : hermesBin;
}

/** Folders whose PATH entries are never shown to a sandboxed bot. */
export function defaultPrivateRoots(extra: string[] = []): string[] {
  return [...new Set([os.homedir(), ...extra].filter(Boolean))];
}
