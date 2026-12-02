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
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new ProfileError(`config file ${file}: "${key}" is not a setting name (use the environment variable's name, e.g. PORT)`);
    const name = key.toUpperCase();
    if (name === 'DATA_DIR' || name === 'CONFIG_FILE') throw new ProfileError(`config file ${file}: ${name} cannot be set from the config file; set it in the environment`);
    if (name in out) throw new ProfileError(`config file ${file}: ${name} is given twice`);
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

/**
 * Read the config file (if any) into `e` for every name `e` does not already have. Returns the file read and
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
    if (e[name] !== undefined) continue;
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

/**
 * Paths on the bots' computer. When that computer is a remote Orgo machine (reached through box.bash), they are
 * the paths the install there uses, whatever this server's DATA_DIR is. Only when the computer is this machine
 * (env.localBox) do they follow the profile.
 */
export function boxPaths(localBox: boolean, p: Profile = profile): BoxPaths {
  if (!localBox) return { files: ZO.files, profiles: ZO.profiles, desk: ZO.desk, deskLogs: ZO.deskLogs };
  return { files: p.paths.files, profiles: p.paths.profiles, desk: p.paths.desk, deskLogs: p.paths.deskLogs };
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
 */
export function persistentSecret(name: string, p: Profile = profile): string {
  if (!p.dataDir) throw new ProfileError(`${name} must be set (generated secrets need DATA_DIR)`);
  const file = path.join(ensureDir(p.paths.secrets), name);
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing) return existing;
  } catch (err: any) { if (err?.code !== 'ENOENT') throw err; }
  const value = crypto.randomBytes(32).toString('base64url');
  // wx: two servers starting at once on one folder must not each write their own.
  try { fs.writeFileSync(file, `${value}\n`, { mode: 0o600, flag: 'wx' }); } catch (err: any) {
    if (err?.code === 'EEXIST') return fs.readFileSync(file, 'utf8').trim();
    throw err;
  }
  return value;
}

/** What the owner may see of the profile: modes and paths, never a secret. */
export function describeProfile(p: Profile = profile) {
  return { mode: p.mode, dataDir: p.dataDir, legacy: p.legacy, configFile: p.configFile, fromConfig: p.fromConfig, paths: p.paths };
}

function load(): Profile {
  try { return loadProfile(process.env); } catch (err: any) {
    if (err instanceof ProfileError) console.error(`[profile] refusing to start: ${err.message}`);
    throw err;
  }
}

/** This process's profile, loaded once on first import (before env.ts reads anything). */
export const profile: Profile = load();
