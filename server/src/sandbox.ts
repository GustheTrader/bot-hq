import crypto from 'node:crypto';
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
 * workspace are not there at all. The network is shared, so the bot still reaches Bot HQ's MCP (MCP_BASE_URL), the
 * free-model relay and its screen's Chrome.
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
  /** An empty folder the sandbox's root is built on, privately (nothing is mounted where the computer can see it). */
  root: string;
  ro: string[];
  rw: string[];
  hide: string[];
  symlinks: Record<string, string>;
  tmpShared: string[];
  /** Root-only files inside a read-only path, shown as readable copies (the host's file is left as it is). */
  copies: string[];
  cwd: string;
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
  /** Root-only files the programs read (see JailSpec.copies). Only metadata: never a file holding a key. */
  copies?: string[];
  extraRo?: string[];
  extraHide?: string[];
}

/** The sandbox for a managed Hermes engine of an outside account. Pure apart from `fsx`. */
export function engineJailSpec(i: EngineJailInput, fsx: FsLike = realFs): JailSpec {
  const uid = sandboxUid(i.userId);
  const ro: string[] = [];
  const symlinks: Record<string, string> = {};
  for (const d of SYSTEM_DIRS) {
    if (!fsx.exists(d)) continue;
    const to = fsx.readlink(d);
    // A merged-/usr system: /bin -> usr/bin. Recreate the link rather than bind it twice.
    if (to) symlinks[d] = to;
    else ro.push(d);
  }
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
    root: '/mnt',
    ro: [...new Set(ro)].filter((p) => !writable.includes(p)),
    rw: [...new Set(writable.filter((p) => fsx.exists(p)))],
    hide: [...new Set([...DEFAULT_HIDE, ...(i.extraHide ?? [])])],
    symlinks,
    tmpShared: i.display ? ['/tmp/.X11-unix'] : [],
    copies: (i.copies ?? []).filter((p) => path.isAbsolute(p) && fsx.exists(p) && ro.some((r) => within(p, r))),
    cwd: i.cwd,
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

/** Give a tree to the sandbox's uid. Links are re-owned, never followed. */
export function chownTree(root: string, uid: number, gid: number) {
  let st: fs.Stats;
  try { st = fs.lstatSync(root); } catch { return; }
  if (st.uid !== uid || st.gid !== gid) fs.lchownSync(root, uid, gid);
  if (!st.isDirectory()) return;
  for (const name of fs.readdirSync(root)) chownTree(path.join(root, name), uid, gid);
}

/**
 * Remove every symlink under `root` that leads outside `allowed`. Run while the bot is stopped, before Bot HQ (as root)
 * writes into a home the bot owns: otherwise the bot could swap a file Bot HQ writes, or reads back to its account,
 * for a link to /root/.zo_secrets or Bot HQ's .env. Links within its own paths (its sign-ins, Hermes' own) stay.
 */
export function removeEscapingLinks(root: string, allowed: string[]): string[] {
  const removed: string[] = [];
  const ok = allowed.map((a) => { try { return fs.realpathSync(a); } catch { return path.resolve(a); } });
  const walk = (p: string) => {
    let st: fs.Stats;
    try { st = fs.lstatSync(p); } catch { return; }
    if (st.isSymbolicLink()) {
      const to = path.resolve(path.dirname(p), fs.readlinkSync(p));
      // Resolve what exists of the target, so a chain of links is judged by where it ends.
      let real = to;
      try { real = fs.realpathSync(to); } catch { /* dangling: judged by its text */ }
      if (!ok.some((a) => within(real, a))) {
        fs.unlinkSync(p);
        removed.push(p);
      }
      return;
    }
    if (st.isDirectory()) for (const name of fs.readdirSync(p)) walk(path.join(p, name));
  };
  walk(root);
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
export function hermesInstallCopies(hermesHome: string): string[] {
  const agent = path.posix.join(hermesHome, 'hermes-agent');
  return ['install-stamp.json', '.hermes-bootstrap-complete'].map((f) => path.posix.join(agent, f));
}

/** Folders whose PATH entries are never shown to a sandboxed bot. */
export function defaultPrivateRoots(extra: string[] = []): string[] {
  return [...new Set([os.homedir(), ...extra].filter(Boolean))];
}
