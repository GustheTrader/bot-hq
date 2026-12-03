import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyServiceExports, parseServices, ServiceConfigError } from './supervisor.js';

/**
 * The runtime profile: which mode this server runs in and where everything it keeps lives.
 *
 * Settings come from three places, first one wins:
 *   1. the environment;
 *   2. a JSON file: CONFIG_FILE when set, else $DATA_DIR/config.json (optional) when DATA_DIR is set;
 *   3. the defaults below.
 * The file's keys are the environment variables' names (case does not matter: "mode" is MODE). Loading it copies
 * every value into process.env for a name that is not set there yet, so all code that reads process.env (env.ts and
 * the rest) sees the file without knowing about it. Strings are copied as they are, numbers as their text, true/false
 * as "1"/"0", objects and arrays as JSON (e.g. EXTRA_MCP_SERVERS), null is skipped. DATA_DIR and CONFIG_FILE cannot
 * be set from the file.
 *
 * This module must load before anything else reads process.env: env.ts and grok-guard.ts import it first.
 *
 * With DATA_DIR unset (the Zo server today) every default is exactly today's path: the repository's data/ folder,
 * /root/grokbot, /home/workspace, /opt/hq. These literals live here and nowhere else in server/src. With DATA_DIR
 * set, everything the server keeps lives under that one folder (see docs/PROFILE.md).
 */

export type Mode = 'local' | 'cloud';
export const MODES: readonly Mode[] = ['local', 'cloud'];

/** Today's Zo paths: the defaults when DATA_DIR is unset, and always the paths on a remote (Orgo) computer. */
export const ZO = {
  files: '/root/grokbot/files',
  profiles: '/root/grokbot/profiles',
  localScreens: '/root/grokbot/local-screens',
  workspace: '/home/workspace',
  desk: '/opt/hq',
  deskLogs: '/var/log/hq',
  t3Versions: '/root/.t3/runtime/versions',
  home: '/root',
} as const;

/**
 * The repository's data/ folder, as the server has always found it (relative to src/ and to dist/ alike). db, engines
 * and macro-auth keep using `.pathname` and deploy/provider-keys `fileURLToPath`, exactly as before.
 */
const repoData = (name: string) => new URL(`../../data/${name}`, import.meta.url);

export class ProfileError extends Error {}

type Env = Record<string, string | undefined>;

// ---------------------------------------------------------------- config.json

/** The config file in effect, or null. CONFIG_FILE must exist; $DATA_DIR/config.json may be missing. */
export function configFileFor(e: Env): { file: string; required: boolean } | null {
  if (e.CONFIG_FILE) return { file: path.resolve(e.CONFIG_FILE), required: true };
  if (e.DATA_DIR) return { file: path.join(path.resolve(e.DATA_DIR), 'config.json'), required: false };
  return null;
}

/** A config file's values as environment strings. Throws a ProfileError that names the file and the problem. */
export function parseConfig(text: string, file: string): Record<string, string> {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (err: any) {
    throw new ProfileError(`config file ${file} is not valid JSON: ${err?.message ?? err}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProfileError(`config file ${file} must hold one JSON object, e.g. {"MODE": "cloud", "PORT": 8797}`);
  }
  // JSON.parse keeps only the last of two identical keys, so look at the keys as written.
  const seen = new Set<string>();
  for (const key of topLevelKeys(text)) {
    const name = key.toUpperCase();
    if (seen.has(name)) throw new ProfileError(`config file ${file}: ${name} is given twice`);
    seen.add(name);
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new ProfileError(`config file ${file}: "${key}" is not a setting name (use the environment variable's name, e.g. PORT)`);
    const name = key.toUpperCase();
    if (name === 'DATA_DIR' || name === 'CONFIG_FILE') throw new ProfileError(`config file ${file}: ${name} cannot be set from the config file; set it in the environment`);
    if (value === null || value === undefined) continue;
    if (typeof value === 'string') out[name] = value;
    else if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new ProfileError(`config file ${file}: ${name} must be a finite number`);
      out[name] = String(value);
    } else if (typeof value === 'boolean') out[name] = value ? '1' : '0';
    else out[name] = JSON.stringify(value);
  }
  return out;
}

/** The keys of the top-level object of `text`, which must be valid JSON, as written (duplicates included). */
function topLevelKeys(text: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
    else if (ch === '"') {
      const start = i;
      for (i++; text[i] !== '"'; i++) if (text[i] === '\\') i++;
      if (depth !== 1) continue;
      let j = i + 1;
      while (/\s/.test(text[j] ?? '')) j++;
      if (text[j] === ':') keys.push(JSON.parse(text.slice(start, i + 1)));
    }
  }
  return keys;
}

/**
 * Read the config file (if any) into `e` for every name `e` does not already have (an empty value counts as not
 * set, so a blank `KEY=` line in .env does not hide the file's value). Returns the file read and
 * the names it supplied.
 */
export function applyConfig(e: Env = process.env): { file: string | null; applied: string[] } {
  const where = configFileFor(e);
  if (!where) return { file: null, applied: [] };
  let text: string;
  try { text = fs.readFileSync(where.file, 'utf8'); } catch (err: any) {
    if (err?.code === 'ENOENT' && !where.required) return { file: null, applied: [] };
    throw new ProfileError(`config file ${where.file} could not be read: ${err?.code === 'ENOENT' ? 'it does not exist' : err?.message ?? err}`);
  }
  const values = parseConfig(text, where.file);
  const applied: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    if (e[name] !== undefined && e[name] !== '') continue;
    e[name] = value;
    applied.push(name);
  }
  return { file: where.file, applied };
}

// ---------------------------------------------------------------- the profile

export interface Paths {
  /** SQLite database (DB_PATH overrides). */
  db: string;
  /** Managed bots' Hermes homes (ENGINES_DIR). */
  engines: string;
  /** The Hermes home that holds the shared Macro sign-in (MACRO_AUTH_HOME). */
  macroAuth: string;
  /** Auto-deploy state and the activity file it reads. */
  deploy: string;
  /** Model API keys saved from Settings (PROVIDER_KEYS_FILE). */
  providerKeys: string;
  /** The bots' Library on this machine: <files>/<botId> (ACP harness homes in <files>/.homes). */
  files: string;
  /** Chrome profiles on this machine: <profiles>/<botId>. */
  profiles: string;
  /** COMPUTER_PROVIDER=local screens: VNC password, pid files, logs (LOCAL_SCREENS_DIR). */
  localScreens: string;
  /** The workspace (was /home/workspace): Projects/, Skills/, the data plane's workspace root, Code's root. */
  workspace: string;
  /** Where new folders and clones go (WORKSPACE_PROJECTS_DIR). */
  projects: string;
  skillsZo: string;
  skillsAnthropic: string;
  /** Synced skill packs, one folder per pack key (SKILLS_PACKS_DIR; see skill-packs.ts). */
  skillsPacks: string;
  /** The data plane's search catalog (DATA_CATALOG). */
  dataCatalog: string;
  /** The desk scripts (server/box) on this machine (was /opt/hq). */
  desk: string;
  deskLogs: string;
  /** The primary bot's Hermes home (HERMES_HOME_PRIMARY). */
  hermesHome: string;
  /** Generated secrets, mode 0700 (DATA_DIR only). */
  secrets: string;
  /** Reserved for the service supervisor (LC-03): its logs and state. */
  services: string;
  /** Where T3 Code installs its versions (not data: T3's own install). */
  t3Versions: string;
  /** HOME for child processes when the server's own HOME is unset. */
  homeFallback: string;
}

export interface Profile {
  mode: Mode;
  /** Absolute DATA_DIR, or null for the legacy (Zo) layout. */
  dataDir: string | null;
  /** True when DATA_DIR is unset: every default is today's Zo path and today's hard requirements apply. */
  legacy: boolean;
  configFile: string | null;
  /** Names the config file supplied (environment values always win). */
  fromConfig: string[];
  paths: Paths;
}

/** MODE: local or cloud (default cloud: Zo is today's cloud workspace). Anything else refuses to start. */
export function parseMode(v: string | undefined): Mode {
  const m = (v ?? '').trim().toLowerCase();
  if (!m) return 'cloud';
  if ((MODES as readonly string[]).includes(m)) return m as Mode;
  throw new ProfileError(`MODE must be "local" or "cloud", not "${v}"`);
}

/** The paths for a data folder, or (null) today's Zo layout. Environment overrides are applied by their readers. */
export function pathsFor(dataDir: string | null, e: Env = process.env): Paths {
  if (!dataDir) {
    return {
      db: repoData('grokbot.db').pathname,
      engines: repoData('engines').pathname,
      macroAuth: repoData('macro-auth').pathname,
      deploy: fileURLToPath(repoData('deploy')),
      providerKeys: fileURLToPath(repoData('provider-keys.json')),
      files: ZO.files,
      profiles: ZO.profiles,
      localScreens: ZO.localScreens,
      workspace: ZO.workspace,
      projects: `${ZO.workspace}/Projects`,
      skillsZo: `${ZO.workspace}/Skills`,
      skillsAnthropic: `${ZO.workspace}/Skills-anthropic/skills`,
      skillsPacks: `${ZO.workspace}/Skills-packs`,
      dataCatalog: `${ZO.workspace}/Projects/dsh-envopt/bench/catalog.sqlite`,
      desk: ZO.desk,
      deskLogs: ZO.deskLogs,
      hermesHome: path.join(os.homedir(), '.hermes'),
      secrets: fileURLToPath(repoData('secrets')),
      services: fileURLToPath(repoData('services')),
      t3Versions: ZO.t3Versions,
      homeFallback: ZO.home,
    };
  }
  const d = (...p: string[]) => path.join(dataDir, ...p);
  const home = e.HOME || os.homedir();
  return {
    db: d('grokbot.db'),
    engines: d('engines'),
    macroAuth: d('macro-auth'),
    deploy: d('deploy'),
    providerKeys: d('provider-keys.json'),
    files: d('files'),
    profiles: d('profiles'),
    localScreens: d('local-screens'),
    workspace: d('workspace'),
    projects: d('workspace', 'Projects'),
    skillsZo: d('workspace', 'Skills'),
    skillsAnthropic: d('workspace', 'Skills-anthropic', 'skills'),
    skillsPacks: d('workspace', 'Skills-packs'),
    dataCatalog: d('workspace', 'Projects', 'dsh-envopt', 'bench', 'catalog.sqlite'),
    desk: d('desk'),
    deskLogs: d('desk', 'logs'),
    hermesHome: d('hermes'),
    secrets: d('secrets'),
    services: d('services'),
    t3Versions: path.join(home, '.t3', 'runtime', 'versions'),
    homeFallback: home,
  };
}

/** Work out the profile from an environment that already has the config file applied. Pure: creates nothing. */
export function resolveProfile(e: Env = process.env, configFile: string | null = null, fromConfig: string[] = []): Profile {
  const mode = parseMode(e.MODE);
  const dataDir = e.DATA_DIR ? path.resolve(e.DATA_DIR) : null;
  return { mode, dataDir, legacy: !dataDir, configFile, fromConfig, paths: pathsFor(dataDir, e) };
}

/** Load the config file into `e`, then resolve. Also creates DATA_DIR and its secrets folder (0700). */
export function loadProfile(e: Env = process.env): Profile {
  const { file, applied } = applyConfig(e);
  // Supervised services (SERVICES, off when unset) say where Bot HQ reaches them, e.g. BUILDFLOW_URL: set those
  // now, before env.ts reads them. A bad SERVICES value refuses to start, like a bad config file.
  try { applyServiceExports(parseServices(e.SERVICES, { ...e, DATA_DIR: e.DATA_DIR ? path.resolve(e.DATA_DIR) : undefined }), e); } catch (err) {
    if (err instanceof ServiceConfigError) throw new ProfileError(err.message);
    throw err;
  }
  const p = resolveProfile(e, file, applied);
  if (p.dataDir) {
    ensureDir(p.dataDir);
    ensureDir(p.paths.secrets);
  }
  return p;
}

// ---------------------------------------------------------------- paths on the bots' computer

export interface BoxPaths {
  /** The bots' Library: <files>/<botId>. */
  files: string;
  /** Chrome profiles: <profiles>/<botId>. */
  profiles: string;
  /** Where desk.ts installs server/box/ and runs it. */
  desk: string;
  deskLogs: string;
}

/** Where the bots' Library and Chrome profiles sit on their computer by default (env.boxRoot, BOX_ROOT). */
export const ZO_BOX_ROOT = '/root/grokbot';

/**
 * Paths on the bots' computer. When that computer is remote (an Orgo machine or an Agent37 sandbox, reached through
 * box.bash), they are under `root` (env.boxRoot: /root/grokbot, Agent37's volume, or BOX_ROOT), whatever this
 * server's DATA_DIR is. Only when the computer is this machine and DATA_DIR is set do they follow the profile.
 * Use env.onBox rather than calling this, so every caller sees the same root.
 */
export function boxPaths(localBox: boolean, p: Profile = profile, root: string = ZO_BOX_ROOT): BoxPaths {
  if (localBox && !p.legacy) return { files: p.paths.files, profiles: p.paths.profiles, desk: p.paths.desk, deskLogs: p.paths.deskLogs };
  return { files: `${root}/files`, profiles: `${root}/profiles`, desk: ZO.desk, deskLogs: ZO.deskLogs };
}

// ---------------------------------------------------------------- helpers

/** Create a folder (and its parents) if missing, private by default. An existing folder is left as it is. */
export function ensureDir(dir: string, mode = 0o700): string {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode });
  return dir;
}

/** A path as one shell word: unchanged when it needs no quoting (so today's commands stay as they were). */
export function shellPath(p: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`;
}

/**
 * A secret this server makes for itself once and keeps in <secrets>/<name> (0600), e.g. the session secret in a
 * fresh data folder. Only in DATA_DIR mode: the legacy layout keeps its secrets in .env.
 *
 * The file appears complete or not at all: the value is written to a temporary file first and then hard-linked to
 * its name, which fails if the name exists (O_EXCL semantics). Two servers starting at once on one folder therefore
 * agree on the first one's value, and a crash can never leave a half-written secret behind. On a filesystem without
 * hard links the file is created with O_EXCL and written in place instead: starts still agree, and a reader that
 * finds it empty waits briefly for the writer. An empty file is not a secret: it refuses to start instead of keying
 * every signature with nothing. `link` is fs.linkSync (tests pass one that fails).
 */
export function persistentSecret(name: string, p: Profile = profile, link: (from: string, to: string) => void = fs.linkSync): string {
  if (!p.dataDir) throw new ProfileError(`${name} must be set (generated secrets need DATA_DIR)`);
  const file = path.join(ensureDir(p.paths.secrets), name);
  const read = (): string | null => {
    for (let tries = 0; ; tries++) {
      let text: string;
      try { text = fs.readFileSync(file, 'utf8'); } catch (err: any) {
        if (err?.code === 'ENOENT') return null;
        throw err;
      }
      const value = text.trim();
      if (value) return value;
      // Possibly another start writing in place (no hard links): give it a moment before calling the file broken.
      if (tries >= 20) throw new ProfileError(`${file} is empty; delete it to have a new ${name} generated, or put the secret in it`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  };
  const existing = read();
  if (existing !== null) return existing;
  const value = crypto.randomBytes(32).toString('base64url');
  const writeAll = (target: string) => {
    const fd = fs.openSync(target, 'wx', 0o600);
    try {
      fs.writeSync(fd, `${value}\n`);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  };
  const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  writeAll(temp);
  try {
    link(temp, file);
    return value;
  } catch (err: any) {
    if (err?.code === 'EEXIST') return read() ?? persistentSecret(name, p, link); // another start got there first
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK'].includes(err?.code)) throw err;
  } finally { fs.rmSync(temp, { force: true }); }
  // No hard links here: create the file itself exclusively.
  try { writeAll(file); } catch (err: any) {
    if (err?.code === 'EEXIST') return read() ?? persistentSecret(name, p, link);
    throw err;
  }
  return value;
}

/**
 * The environment overrides of the profile's paths, as their readers apply them (env.ts, workspace.ts,
 * skill-library.ts, dataplane/fs.ts, provider-keys.ts). `orEmpty`: an empty value also falls back to the default.
 */
const OVERRIDES: { key: keyof Paths; name: string; orEmpty?: boolean }[] = [
  { key: 'db', name: 'DB_PATH' },
  { key: 'engines', name: 'ENGINES_DIR' },
  { key: 'macroAuth', name: 'MACRO_AUTH_HOME' },
  { key: 'hermesHome', name: 'HERMES_HOME_PRIMARY' },
  { key: 'localScreens', name: 'LOCAL_SCREENS_DIR' },
  { key: 'providerKeys', name: 'PROVIDER_KEYS_FILE', orEmpty: true },
  { key: 'projects', name: 'WORKSPACE_PROJECTS_DIR' },
  { key: 'skillsZo', name: 'SKILLS_ZO_DIR' },
  { key: 'skillsAnthropic', name: 'SKILLS_ANTHROPIC_DIR' },
  { key: 'skillsPacks', name: 'SKILLS_PACKS_DIR' },
  { key: 'dataCatalog', name: 'DATA_CATALOG' },
];

/** The paths the server actually uses: the profile's defaults with the environment overrides applied. */
export function effectivePaths(p: Profile = profile, e: Env = process.env): Paths {
  const out = { ...p.paths };
  for (const { key, name, orEmpty } of OVERRIDES) {
    const v = e[name];
    if (v === undefined || (orEmpty && !v)) continue;
    out[key] = v;
  }
  return out;
}

/** What the owner may see of the profile: modes and paths, never a secret. `paths` are the ones in use. */
export function describeProfile(p: Profile = profile, e: Env = process.env) {
  return { mode: p.mode, dataDir: p.dataDir, legacy: p.legacy, configFile: p.configFile, fromConfig: p.fromConfig, paths: effectivePaths(p, e), defaults: p.paths };
}

/** SESSION_SECRET's placeholder in .env.example. Publicly known, so DATA_DIR mode never signs with it. */
export const EXAMPLE_SESSION_SECRET = 'change-me-to-a-long-random-string';

export type ComputerProvider = 'orgo' | 'local' | 'agent37';

/**
 * COMPUTER_PROVIDER, in any case. Legacy (DATA_DIR unset): "local" or "agent37", anything else Orgo, as before.
 * DATA_DIR: local when unset, "local", "orgo" or "agent37", anything else refuses to start (a typo must not
 * silently run the bots' shell commands on this machine).
 */
export function parseComputerProvider(v: string | undefined, legacy: boolean): ComputerProvider {
  const c = (v ?? '').trim().toLowerCase();
  if (legacy) return c === 'local' ? 'local' : c === 'agent37' ? 'agent37' : 'orgo';
  if (!c) return 'local';
  if (c === 'local' || c === 'orgo' || c === 'agent37') return c;
  throw new ProfileError(`COMPUTER_PROVIDER must be "local", "orgo" or "agent37", not "${v}"`);
}

/**
 * With DATA_DIR set and the bots' computer being this machine, the Library and Chrome profiles are read from
 * DATA_DIR. Nothing moves the folders an install kept at today's Zo paths, so say so when they are still there.
 */
export function movedDataNotice(localBox: boolean, p: Profile = profile, exists: (f: string) => boolean = fs.existsSync): string | null {
  if (p.legacy || !localBox) return null;
  const left = ([[ZO.files, p.paths.files], [ZO.profiles, p.paths.profiles]] as const)
    .filter(([was, now]) => was !== now && exists(was) && !exists(now));
  if (!left.length) return null;
  return `DATA_DIR is set, so ${left.map(([was, now]) => `${now} is used instead of ${was}`).join(' and ')}. `
    + `The old folder${left.length > 1 ? 's are' : ' is'} still there and ${left.length > 1 ? 'are' : 'is'} not read: move ${left.length > 1 ? 'them' : 'it'} (docs/PROFILE.md, "Moving an existing install").`;
}

function load(): Profile {
  try { return loadProfile(process.env); } catch (err: any) {
    if (err instanceof ProfileError) console.error(`[profile] refusing to start: ${err.message}`);
    throw err;
  }
}

/** This process's profile, loaded once on first import (before env.ts reads anything). */
export const profile: Profile = load();
