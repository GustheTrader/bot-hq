import { execFile, spawn } from 'node:child_process';
import { decidedEnv, keysStamp, patchConfig, patchEnv, patchFile, savedEnv } from './provider-keys.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import YAML from 'yaml';
import { displayFor } from './box.js';
import { cdpUrlFor, screenFor } from './computer.js';
import { db } from './db.js';
import { env } from './env.js';
import { profile } from './profile.js';
import type { EngineInfo, EngineProvider } from './types.js';
import { MACRO_SERVER, macroEnabled, macroServerConfig, unlinkMacroTokens } from './macro.js';
import { freeModelConfig, ownsComputer } from './computer-owner.js';
import { HQ_FREE, hqFreeEntry } from './free-llm.js';
import { accountGhDir, useAccountGithub } from './account-github.js';
import { claudeDir, codexDir, linkEngineSignIns, grokLinked, linkGrokSignIn, onSignInChange, signedIn, signInFile, withoutGrok } from './user-models.js';
import { botHqPaths, botNet, chownTree, defaultPrivateRoots, engineJailSpec, hermesInstallCopies, hermesInstallDirs, jailCommand, jailHermesBin, jailXDir, loopbackPort, removeEscapingLinks, sandboxState, sandboxUid } from './sandbox.js';

/**
 * Every bot is run by a Hermes agent.
 *
 * - The 'primary' engine is a Hermes gateway that already runs on the computer (HERMES_URL, home
 *   HERMES_HOME_PRIMARY). It has its own life: messaging, memory, model. We only talk to its API
 *   server; we never write its config, restart it or stop it.
 * - A 'managed' engine is a Hermes home of our own under ENGINES_DIR/<botId> with its own
 *   `hermes gateway run`, started here and left running when this server exits. Its home sits
 *   outside ~/.hermes, so Hermes treats it as a separate tenant beside the primary gateway.
 */

export type EngineKind = 'primary' | 'managed';
export interface Engine { kind: EngineKind; url: string; key: string; home: string }

const botRow = (botId: string) => db.prepare('SELECT * FROM bots WHERE id=?').get(botId) as any;

// ---------- small file helpers ----------

// A managed home may belong to a sandboxed bot, which can put a link where a file was. Bot HQ runs as root, so its own
// files there (config.yaml, .env, the keys stamp, SOUL.md) are read and written without following a link: else the bot
// could have Bot HQ read /root/.hermes/.env back into it, or overwrite Bot HQ's own .env.
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

/** A file's text, refusing a link. */
function readOwnFile(file: string): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
  try { return fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
}

/** Write a file, refusing a link. */
function writeOwnFile(file: string, content: string, mode = 0o644) {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | NOFOLLOW, mode);
  try { fs.writeFileSync(fd, content); } finally { fs.closeSync(fd); }
}

/** KEY=value lines of a dotenv file (quotes stripped). Missing file = {}. */
function readDotenv(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  let text = '';
  try { text = readOwnFile(file); } catch { return out; }
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

function readYaml(file: string): any {
  try { return YAML.parse(readOwnFile(file)) ?? {}; } catch { return {}; }
}

function writePrivate(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeOwnFile(file, content, 0o600);
  fs.chmodSync(file, 0o600);
}

// ---------- identity ----------

/** Token a bot's Hermes agent presents to this server's MCP endpoint. `primary` names the primary bot. */
export function mcpToken(botId: string): string {
  return crypto.createHmac('sha256', env.sessionSecret).update(`mcp:${botId}`).digest('hex');
}

export function primaryBotId(): string | null {
  return (db.prepare("SELECT id FROM bots WHERE engine='primary' LIMIT 1").get() as any)?.id ?? null;
}

export function engineKind(botId: string): EngineKind | null {
  const e = botRow(botId)?.engine;
  return e === 'primary' || e === 'managed' ? e : null;
}

const homeFor = (botId: string) => path.join(env.enginesDir, botId);

let cachedPrimaryKey: string | null = null;
function primaryKey(): string {
  if (env.hermesKey) return env.hermesKey;
  if (cachedPrimaryKey === null) cachedPrimaryKey = readDotenv(path.join(env.hermesHome, '.env')).API_SERVER_KEY ?? '';
  return cachedPrimaryKey;
}

// ---------- assignment ----------

function freePort(): number {
  const used = new Set((db.prepare('SELECT engine_port FROM bots WHERE engine_port IS NOT NULL').all() as any[]).map((r) => r.engine_port as number));
  let p = env.enginePortBase;
  while (used.has(p)) p++;
  return p;
}

/** Give a new agent bot its engine: the existing agent if nobody has it yet, otherwise one of our own. */
export function assignEngine(botId: string): EngineKind {
  const b = botRow(botId);
  if (!b) throw new Error('bot not found');
  if (b.engine === 'primary' || b.engine === 'managed') return b.engine;
  if (!primaryBotId()) {
    db.prepare("UPDATE bots SET engine='primary', engine_port=NULL WHERE id=?").run(botId);
    return 'primary';
  }
  db.prepare("UPDATE bots SET engine='managed', engine_port=? WHERE id=?").run(freePort(), botId);
  return 'managed';
}

// ---------- a managed bot's Hermes home ----------

/** Model credentials a managed agent may inherit from the primary agent. Never messaging tokens. */
const SHARED_ENV = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENROUTER_API_KEY', 'XAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'NOUS_API_KEY',
  'OLLAMA_API_KEY', 'KILOCODE_API_KEY', 'OPENCODE_ZEN_API_KEY',
  'FIRECRAWL_API_KEY', 'TAVILY_API_KEY', 'EXA_API_KEY', 'PARALLEL_API_KEY',
];

/** Parts of the primary agent's config a managed agent starts from, so it reaches the same models. */
const SHARED_CONFIG = ['model', 'providers', 'custom_providers', 'auxiliary', 'fallback_model', 'fallback_providers'];

function soul(b: any): string {
  const owner = (db.prepare('SELECT name FROM users WHERE id=?').get(b.user_id) as any)?.name ?? 'the user';
  const role = b.label ? `, ${b.label}` : '';
  return [
    `You are ${b.name}${role}. You work for ${owner} as one of a small team of AI agents, each with its own screen on a shared computer.`,
    b.description ? `\n${b.description}` : '',
    '\nYou are direct, warm and brief. You do the work rather than describe it, and you say plainly what you did and what you could not do.',
    '',
  ].join('\n');
}

/** Rewrite the persona file after a rename or a new description. The primary agent keeps its own. */
export function syncPersona(botId: string) {
  const b = botRow(botId);
  if (!b || b.engine !== 'managed') return;
  const home = homeFor(botId);
  if (!fs.existsSync(home)) return;
  writeOwnFile(path.join(home, 'SOUL.md'), soul(b));
}

function extraMcpServers(): Record<string, any> {
  if (!env.extraMcpServers) return {};
  try {
    const v = JSON.parse(env.extraMcpServers);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    console.warn('[engine] EXTRA_MCP_SERVERS is not valid JSON; ignored');
    return {};
  }
}

/** Create or refresh the home. config.yaml is created once; after that only the keys we own are patched. */
async function writeHome(botId: string): Promise<{ home: string; key: string; display: string | null; cdp: string }> {
  const b = botRow(botId);
  const home = homeFor(botId);
  fs.mkdirSync(path.join(home, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(home, 'locks'), { recursive: true });
  fs.chmodSync(home, 0o700);

  // Its screen decides which display and which Chrome it drives. Only meaningful on the computer itself.
  let display: string | null = null;
  let cdp = '';
  if (env.localBox) {
    try {
      const s = await screenFor(b.user_id, botId);
      display = displayFor(s.screenId);
      cdp = cdpUrlFor(botId, s.screenId);
    } catch (e: any) {
      console.warn(`[engine] no screen for ${b.name} yet: ${e?.message ?? e}`);
    }
  }

  const cwd = env.localBox ? `${env.onBox.files}/${botId}` : path.join(home, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });

  // A bot of an account that does not own the computer starts clean: the free open-weight model only, and none of
  // the owner's model settings, keys or subscription sign-ins.
  const outside = !ownsComputer(b.user_id);
  const cfgFile = path.join(home, 'config.yaml');
  const fresh = !fs.existsSync(cfgFile);
  const cfg = fresh ? {} : readYaml(cfgFile);
  const served = outside && env.freeProvider === HQ_FREE ? hqFreeEntry(botId, mcpToken(botId)) : undefined;
  if (fresh) {
    const primary = readYaml(path.join(env.hermesHome, 'config.yaml'));
    if (outside) Object.assign(cfg, freeModelConfig(primary, env.freeProvider, env.freeModel, served));
    else for (const k of SHARED_CONFIG) if (primary[k] !== undefined) cfg[k] = primary[k];
    cfg.agent = { reasoning_effort: 'medium' };
  } else if (served) {
    // An outside bot made before the free model moved to Bot HQ moves to it too. Its older entries (copied from the
    // owner's settings) are dropped: their keys are out of its sandbox's reach, so they only showed as choices that fail.
    cfg.providers = { [HQ_FREE]: served };
    cfg.model = { ...(cfg.model ?? {}), default: env.freeModel, provider: HQ_FREE };
  }
  // Bot Central stays on the account's own Grok sign-in.
  if (served && !b.central && (b.provider !== HQ_FREE || b.model !== env.freeModel) && (b.harness ?? 'hermes') === 'hermes') {
    db.prepare('UPDATE bots SET provider=?, model=? WHERE id=?').run(HQ_FREE, env.freeModel, botId);
  }
  cfg.platform_toolsets = { ...(cfg.platform_toolsets ?? {}), api_server: ['hermes-api-server', ...(display ? ['computer_use'] : [])] };
  cfg.terminal = { ...(cfg.terminal ?? {}), cwd };
  // A sandboxed bot's commands run in its jail, which is what keeps the computer safe, so Hermes does not stop to ask
  // before a "risky" one: nothing in Bot HQ shows that question, and the turn would wait on it until stopped. An outside
  // bot that is not sandboxed (SANDBOX_OUTSIDE_BOTS=0) gets Hermes' own approvals back.
  if (engineSandboxed(botId)) cfg.approvals = { ...(cfg.approvals ?? {}), mode: 'off' };
  else if (outside && cfg.approvals?.mode === 'off') delete cfg.approvals.mode;
  if (cdp) cfg.browser = { ...(cfg.browser ?? {}), cdp_url: cdp };
  // Beside other profiles, Hermes expects one gateway for them all and refuses to run another unless told so here.
  if (hermesRoot(home) !== path.resolve(home)) cfg.gateway = { ...(cfg.gateway ?? {}), standalone: true };
  cfg.mcp_servers = {
    ...(cfg.mcp_servers ?? {}),
    ...extraMcpServers(),
    hq: { url: `${env.mcpBaseUrl}/mcp/${botId}`, headers: { Authorization: `Bearer ${mcpToken(botId)}` }, timeout: 1800, connect_timeout: 30 },
  };
  // Macro (macro.com), passed through Bot HQ so that changes can ask first (see macro.ts).
  if (macroEnabled()) cfg.mcp_servers[MACRO_SERVER] = macroServerConfig(`${env.mcpBaseUrl}/mcp/${botId}`, mcpToken(botId));
  else delete cfg.mcp_servers[MACRO_SERVER];
  unlinkMacroTokens(home);
  // Cheaper Inference, while its key is saved (see provider-keys.ts).
  writePrivate(cfgFile, patchConfig(YAML.stringify(cfg), botId, mcpToken(botId), outside ? false : undefined));

  if (!fs.existsSync(path.join(home, 'SOUL.md'))) writeOwnFile(path.join(home, 'SOUL.md'), soul(b));

  // Subscription sign-ins live in auth.json. Start from the primary agent's; later sign-ins are this bot's own.
  // Not the Grok one: its refresh tokens work once, so a bot refreshing a copy signs the computer itself out of Grok.
  const auth = path.join(home, 'auth.json');
  if (!outside && !fs.existsSync(auth)) {
    try { writePrivate(auth, JSON.stringify(withoutGrok(JSON.parse(fs.readFileSync(path.join(env.hermesHome, 'auth.json'), 'utf8'))), null, 2)); } catch { /* the primary agent has none */ }
  }

  // .env is ours entirely: the API server plus inherited model keys. Keys the user added by hand are kept.
  const envFile = path.join(home, '.env');
  const mine = readDotenv(envFile);
  const key = mine.API_SERVER_KEY || crypto.randomBytes(24).toString('hex');
  const primaryEnv = readDotenv(path.join(env.hermesHome, '.env'));
  const vars: Record<string, string> = { ...mine };
  const decided = decidedEnv();
  if (!outside) {
    for (const k of SHARED_ENV) {
      const v = primaryEnv[k] ?? (decided.has(k) ? undefined : process.env[k]);
      if (v && !vars[k]) vars[k] = v;
    }
    // Keys saved under Settings → Subscriptions win over copies made earlier.
    Object.assign(vars, savedEnv());
  }
  Object.assign(vars, { API_SERVER_ENABLED: 'true', API_SERVER_KEY: key, API_SERVER_PORT: String(b.engine_port), API_SERVER_HOST: '127.0.0.1' });
  if (cdp) vars.BROWSER_CDP_URL = cdp; else delete vars.BROWSER_CDP_URL;
  writePrivate(envFile, Object.entries(vars).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  writePrivate(path.join(home, KEYS_STAMP), keysStamp());

  return { home, key, display, cdp };
}

/**
 * Whether a bot's saved config reaches Macro the way this server writes it. A gateway still running from before that
 * changed has to restart, or it keeps its old route, around the approvals.
 */
export function macroRouteCurrent(botId: string, home = homeFor(botId)): boolean {
  const want = macroEnabled() ? macroServerConfig(`${env.mcpBaseUrl}/mcp/${botId}`, mcpToken(botId)).url : undefined;
  try { return readYaml(path.join(home, 'config.yaml'))?.mcp_servers?.[MACRO_SERVER]?.url === want; } catch { return false; }
}

/**
 * Puts a key change into one agent's files: a managed bot's home, or the primary agent's own (`null`), which is
 * managed by hand, so only the lines this app is responsible for change.
 */
export function writeKeys(botId: string | null, changes: Record<string, string | null>, previous: string | null) {
  // The owner's keys are never written into a bot of another account.
  if (botId) { const owner = botRow(botId)?.user_id; if (owner && !ownsComputer(owner)) return; }
  const home = botId ? homeFor(botId) : env.hermesHome;
  if (!fs.existsSync(path.join(home, 'config.yaml'))) {
    if (botId) return; // not set up yet: it gets the keys when it first starts
    throw new Error('the primary agent has no config.yaml');
  }
  patchFile(path.join(home, '.env'), (text) => patchEnv(text, changes, previous));
  const slug = botId ?? 'primary';
  patchFile(path.join(home, 'config.yaml'), (text) => patchConfig(text, slug, mcpToken(slug)));
}

const KEYS_STAMP = 'bothq-keys.stamp';
/** Whether this agent was started with the keys saved now. */
export function keysCurrent(botId: string, home = homeFor(botId)): boolean {
  let had = '';
  try { had = readOwnFile(path.join(home, KEYS_STAMP)).trim(); } catch { /* started before keys were saved here */ }
  return had === keysStamp();
}

/**
 * Restarts a managed agent that is running, so it reads changed keys; one that isn't reads them when it next starts.
 * False when it started working meanwhile and should be tried again.
 */
export async function restartIfRunning(botId: string, busy: () => boolean): Promise<boolean> {
  await starting.get(botId)?.catch(() => {});
  if (busy()) return false;
  if (gatewayPid(botId)) await restartEngine(botId);
  return true;
}

// ---------- a managed bot's gateway ----------

async function healthy(url: string, timeoutMs = 2500): Promise<any | null> {
  try {
    const r = await fetch(`${url}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

async function keyAccepted(url: string, key: string): Promise<boolean> {
  try {
    const r = await fetch(`${url}/v1/models`, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(4000) });
    return r.ok;
  } catch { return false; }
}

// ---------- the sandbox for other accounts' bots (sandbox.ts) ----------

const SANDBOX = sandboxState();
if (SANDBOX === 'off') console.warn('[engine] SANDBOX_OUTSIDE_BOTS=0: bots of other accounts run with this server\'s own rights');
const list = (v: string | undefined) => (v ?? '').split(':').map((s) => s.trim()).filter(Boolean);

/** Whether this bot's engine runs in the sandbox: a bot of an account that does not own the computer. */
export function engineSandboxed(botId: string): boolean {
  const b = botRow(botId);
  return !!b && SANDBOX === 'on' && !ownsComputer(b.user_id);
}

/**
 * Where Bot HQ notes a sandboxed gateway's pid (the jail's, as this server sees it). Outside the bot's home, which the
 * bot owns: a pid file it could write would let it have Bot HQ signal any process.
 */
const jailPidFile = (botId: string) => path.join(env.enginesDir, '.jails', `${botId}.pid`);

function jailPid(botId: string): number | null {
  let pid = NaN;
  try { pid = Number(fs.readFileSync(jailPidFile(botId), 'utf8').trim()); } catch { return null; }
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try { process.kill(pid, 0); } catch { return null; }
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    if (!cmd.includes('bot-jail') || !cmd.includes(botId)) return null;
  } catch { return null; }
  return pid;
}

function noteJailPid(botId: string, pid: number | undefined) {
  const dir = path.dirname(jailPidFile(botId));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  if (pid) fs.writeFileSync(jailPidFile(botId), String(pid), { mode: 0o600 });
  else fs.rmSync(jailPidFile(botId), { force: true });
}

/** Written once a bot's engine has run in the sandbox: from then on its home holds what the bot wrote there. */
const jailRanFile = (botId: string) => path.join(env.enginesDir, '.jails', `${botId}.ran`);

/**
 * Hermes keeps each home's Python environment in <home>/installs, and only builds one when it runs as the owner of its
 * install (root), so a sandboxed engine cannot build its own. A home that has never run in the sandbox (a new bot, or
 * one that ran as root until now) gets it built here first, as root: nothing in it is the bot's own work yet. Once
 * the bot has run there, Bot HQ never runs Hermes as root in its home again. After a Hermes update the environment is
 * out of date and the sandboxed engine keeps running on the one it has (Hermes says so in its log).
 */
async function ensureHermesEnvironment(botId: string, home: string): Promise<void> {
  if (fs.existsSync(path.join(home, 'installs'))) return;
  if (fs.existsSync(jailRanFile(botId))) {
    throw new Error("This agent's Python environment is missing. Remove the bot and add it again.");
  }
  await new Promise<void>((resolve, reject) => {
    execFile(env.hermesBin, ['pm', 'repair'], {
      cwd: home,
      timeout: 10 * 60_000,
      env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: path.join(home, 'home'), LANG: 'C.UTF-8', HERMES_HOME: home },
    }, (err, _out, stderr) => {
      if (err) reject(new Error(`could not set up the agent's Python environment: ${String(stderr || err.message).trim().split('\n').pop()}`));
      else resolve();
    });
  });
}

/** The folders of its account's that a sandboxed bot's home links to (its own sign-ins). */
function accountPaths(userId: string): string[] {
  return [accountGhDir(userId), claudeDir(userId), codexDir(userId), path.dirname(signInFile(userId, 'grok'))];
}

/** What a sandboxed bot's jails may write: its engine's home (when it has one), its Library, its account's sign-ins. */
export function botJailPaths(botId: string): { userId: string; home: string | null; libDir: string; accountPaths: string[] } | null {
  const b = botRow(botId);
  if (!b) return null;
  return {
    userId: b.user_id,
    home: b.engine === 'managed' ? homeFor(botId) : null,
    libDir: env.localBox ? `${env.onBox.files}/${botId}` : path.join(homeFor(botId), 'workspace'),
    accountPaths: accountPaths(b.user_id),
  };
}

/** The read-only part every jail of a bot shares: the Hermes install and the PATH folders outside private places. */
export function jailCommon() {
  // Where HERMES_BIN really leads (its install and Python), when that is outside the Hermes home.
  const install = hermesInstallDirs(env.hermesBin);
  // The same path is shown and started: a link's own path does not exist inside the jail (see jailHermesBin).
  const hermesBin = jailHermesBin(env.hermesBin);
  return {
    hermesBin,
    programs: [...(path.isAbsolute(hermesBin) ? [hermesBin] : []), path.join(env.hermesHome, 'hermes-agent'), path.join(env.hermesHome, 'tools'), ...install],
    pathEnv: process.env.PATH ?? '',
    privateRoots: defaultPrivateRoots([profile.paths.workspace, path.dirname(path.resolve(env.dbPath))]),
    copies: hermesInstallCopies(env.hermesHome, install),
    extraRo: list(process.env.SANDBOX_RO),
    extraHide: list(process.env.SANDBOX_HIDE),
    blocked: list(process.env.SANDBOX_BLOCKED),
  };
}

/** The gateway's pid: the sandbox's, or one from the pid file that belongs to this home and is alive. */
function gatewayPid(botId: string): number | null {
  const jailed = jailPid(botId);
  if (jailed) return jailed;
  const home = homeFor(botId);
  let raw = '';
  try { raw = fs.readFileSync(path.join(home, 'gateway.pid'), 'utf8').trim(); } catch { return null; }
  let pid = NaN;
  try {
    const j = JSON.parse(raw);
    if (typeof j === 'number') pid = j;
    else {
      if (j?.hermes_home && path.resolve(j.hermes_home) !== path.resolve(home)) return null;
      pid = Number(j?.pid);
    }
  } catch { pid = Number(raw); }
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try { process.kill(pid, 0); } catch { return null; }
  try {
    if (!fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('gateway')) return null;
  } catch { /* no /proc: trust the pid file */ }
  // A sandboxed bot can write its home's pid file, so for its home the process must also work in it: the gateway
  // that ran here before the sandbox did, and not some other process it names.
  if (engineSandboxed(botId)) {
    try { if (fs.readlinkSync(`/proc/${pid}/cwd`) !== path.resolve(home)) return null; } catch { return null; }
  }
  return pid;
}

/** How long a gateway may take to answer once Hermes is done installing, and how long that install may take. */
const START_LIMIT_MS = 90_000;
const INSTALL_LIMIT_MS = 30 * 60_000;
const INSTALL_TOO_SLOW = 'Hermes did not finish installing within 30 minutes.';

/**
 * Hermes installs its Python packages once per root, on the first start there (minutes, not seconds) and again after
 * an update. A home at <root>/profiles/<name> shares its root's install; any other home is a root of its own.
 */
export function hermesRoot(home: string): string {
  const parent = path.dirname(path.resolve(home));
  return path.basename(parent) === 'profiles' ? path.dirname(parent) : path.resolve(home);
}

/** Is Hermes installing in this home's root? It keeps a file there meanwhile, whose first line is the installer's pid. */
export function isInstalling(home: string): boolean {
  const marker = path.join(hermesRoot(home), '.hermes-update-in-progress');
  try {
    const pid = Number(fs.readFileSync(marker, 'utf8').split('\n')[0].trim());
    // No pid yet: it is just being written. An old file without one, or one whose installer is gone, is a leftover.
    if (!Number.isInteger(pid) || pid <= 1) return Date.now() - fs.statSync(marker).mtimeMs < 60_000;
    try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
  } catch { return false; }
}

/** End a gateway we just spawned, with anything it started (on Windows the `hermes` launcher is only the parent). */
function killSpawned(pid: number | undefined) {
  if (!pid) return;
  if (process.platform === 'win32') { execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {}); return; }
  try { process.kill(-pid, 'SIGTERM'); } catch { /* gone */ }
}

async function stopGateway(botId: string) {
  const pid = gatewayPid(botId);
  if (!pid) return;
  const signal = (sig: NodeJS.Signals) => {
    try { process.kill(-pid, sig); } catch { try { process.kill(pid, sig); } catch { /* gone */ } }
  };
  signal('SIGTERM');
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    try { process.kill(pid, 0); } catch { return; }
  }
  signal('SIGKILL');
  await new Promise((r) => setTimeout(r, 300));
}

const starting = new Map<string, Promise<void>>();
const failures = new Map<string, string>();
const keys = new Map<string, string>();

function managedUrl(botId: string): string {
  return `http://127.0.0.1:${botRow(botId).engine_port}`;
}

function managedKey(botId: string): string {
  let k = keys.get(botId);
  if (!k) {
    k = readDotenv(path.join(homeFor(botId), '.env')).API_SERVER_KEY ?? '';
    if (k) keys.set(botId, k);
  }
  return k;
}

/** Bot Central, and any bot of the computer's owner put on Grok, must run on the computer's Grok sign-in itself, never on a copy. */
function grokCurrent(botId: string): boolean {
  const b = botRow(botId);
  return !(b.central || b.provider === 'xai-oauth') || !ownsComputer(b.user_id) || grokLinked(homeFor(botId), b.user_id);
}

async function startGateway(botId: string): Promise<void> {
  const b = botRow(botId);
  if (!b || b.engine !== 'managed') throw new Error('not a managed engine');
  if (!b.engine_port) db.prepare('UPDATE bots SET engine_port=? WHERE id=?').run(freePort(), botId);
  const url = managedUrl(botId);

  const sandboxed = engineSandboxed(botId);
  // A gateway from an earlier run of this server is still good: use it as it is. Not a bot of another account's that
  // runs outside the sandbox (it started before the sandbox was there): that one is restarted inside it.
  if ((!sandboxed || jailPid(botId)) && macroRouteCurrent(botId) && keysCurrent(botId) && grokCurrent(botId) && (await healthy(url)) && managedKey(botId) && (await keyAccepted(url, managedKey(botId)))) return;
  if (await healthy(url)) {
    if (gatewayPid(botId)) await stopGateway(botId);
    else throw new Error(`Port ${botRow(botId).engine_port} is taken by something else.`);
  }

  const home = homeFor(botId);
  const ownHome = ownsComputer(b.user_id) ? null : path.join(home, 'home');
  const libDir = env.localBox ? `${env.onBox.files}/${botId}` : path.join(home, 'workspace');
  if (sandboxed) {
    // Stopped before Bot HQ writes into the home it owns, and links leading out of its own paths removed, so nothing
    // Bot HQ writes or reads there next can be redirected (see removeEscapingLinks).
    if (gatewayPid(botId)) await stopGateway(botId);
    const own = [home, libDir, ...accountPaths(b.user_id)];
    for (const p of own) {
      // Hermes' Python environment (most of a home's files) is left out: Bot HQ never reads or writes in it.
      const gone = await removeEscapingLinks(p, own, [path.join(home, 'installs')]);
      if (gone.length) console.warn(`[engine] ${b.name}: removed ${gone.length} link(s) leading out of its sandbox`);
    }
  }

  const { key, display, cdp } = await writeHome(botId);
  keys.set(botId, key);
  if (gatewayPid(botId)) await stopGateway(botId);

  // The computer's HOME holds its owner's git, SSH and GitHub sign-ins; another account's engine gets a HOME of its
  // own, set up with that account's GitHub.
  if (ownHome) { useAccountGithub(ownHome, b.user_id); linkEngineSignIns(home, ownHome, b.user_id); }
  // Bot Central, and any bot put on Grok, runs on the computer's Grok sign-in itself, never on a copy of it.
  else if (b.central || b.provider === 'xai-oauth') linkGrokSignIn(home, b.user_id);

  // Another account's engine runs as that account's own unprivileged user, seeing only its own paths (sandbox.ts).
  let command = env.hermesBin;
  let args = ['gateway', 'run', '--no-supervise'];
  if (sandboxed) {
    await ensureHermesEnvironment(botId, home);
    const uid = sandboxUid(b.user_id);
    const mine = [home, libDir, ...accountPaths(b.user_id)].filter((p) => fs.existsSync(p));
    // Every file, Hermes' Python environment included: a start that was cut off partway (a deploy mid-walk) must not
    // leave root-owned files behind that the bot can never write (Hermes then fails at "install state is not writable").
    // A full walk of a bot's ~30k files takes about half a second and does not hold up the server.
    // Library sits inside the home except on a box of its own: walk each place once.
    const tops = mine.filter((p) => !mine.some((q) => q !== p && path.resolve(p).startsWith(path.resolve(q) + path.sep)));
    for (const p of tops) await chownTree(p, uid, uid);
    const xDir = display ? jailXDir(display) : null;
    const common = jailCommon();
    const spec = engineJailSpec({
      userId: b.user_id,
      home,
      cwd: libDir,
      accountPaths: mine.filter((p) => p !== home && p !== libDir),
      programs: common.programs,
      pathEnv: common.pathEnv,
      privateRoots: common.privateRoots,
      // Only its own screen's X socket: a screen not (yet) sandboxed is not shown at all.
      display: !!xDir,
      xDir,
      copies: common.copies,
      // Its own network: Bot HQ's MCP and free-model relay for this bot only, its own Chrome, the internet through the
      // jail's proxy. The gateway's port is served back to this computer, where Bot HQ talks to it.
      net: botNet({
        hqUrl: env.mcpBaseUrl,
        hqPaths: botHqPaths(botId),
        cdpPort: loopbackPort(cdp),
        publish: [Number(botRow(botId).engine_port)],
        blocked: common.blocked,
      }),
      extraRo: common.extraRo,
      extraHide: common.extraHide,
    });
    // The spec names the bot's home, so the jail's command line names the bot (jailPid checks that).
    ({ command, args } = jailCommand(spec, [common.hermesBin, ...args], process.env.SANDBOX_PYTHON || 'python3'));
  } else if (SANDBOX === 'unavailable' && ownHome) {
    console.warn(`[engine] ${b.name}: no sandbox here (needs Linux and root); it runs as this server's user`);
  }
  // Hermes exits at once when another bot is installing in the same root, so wait for that first. Two bots can still
  // begin together; the one that loses goes round again. A sandboxed bot has its environment already (see
  // ensureHermesEnvironment) and could write the marker itself, so it is not looked at there.
  const installing = () => !sandboxed && isInstalling(home);
  const giveUpAt = Date.now() + INSTALL_LIMIT_MS;
  for (let attempt = 1; ; attempt++) {
    if (installing()) console.log(`[engine] ${b.name}: waiting for Hermes to finish installing in ${hermesRoot(home)}`);
    while (installing()) {
      if (Date.now() > giveUpAt) throw new Error(INSTALL_TOO_SLOW);
      await new Promise((r) => setTimeout(r, 1000));
    }
    const { error, sawInstall } = await runGateway({ botId, name: b.name, home, url, command, args, display, ownHome, sandboxed, installing, giveUpAt });
    if (!error) return;
    if (!sawInstall || attempt >= 3) throw new Error(error);
  }
}

interface GatewayRun {
  botId: string; name: string; home: string; url: string; command: string; args: string[]; display: string | null;
  ownHome: string | null; sandboxed: boolean; installing: () => boolean; giveUpAt: number;
}

/** Spawn the gateway once and wait until it answers. */
async function runGateway({ botId, name, home, url, command, args, display, ownHome, sandboxed, installing, giveUpAt }: GatewayRun): Promise<{ error: string | null; sawInstall: boolean }> {
  const log = fs.openSync(path.join(home, 'logs', 'gateway.out.log'), 'a');
  const child = spawn(command, args, {
    cwd: home,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', log, log],
    // Only what the agent needs. None of this server's secrets, and nothing of the primary agent's messaging.
    env: {
      PATH: process.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      HOME: ownHome ?? process.env.HOME ?? profile.paths.homeFallback,
      USER: sandboxed ? 'bot' : process.env.USER ?? 'root',
      LANG: process.env.LANG ?? 'C.UTF-8',
      HERMES_HOME: home,
      HERMES_GATEWAY_LOCK_DIR: path.join(home, 'locks'),
      // Hermes' browser tool talks to a helper process it finds under this folder. With the default
      // (one folder per HOME) every agent on the computer would end up driving the same browser.
      BH_HOME: path.join(home, 'browser-harness'),
      ...(display ? { DISPLAY: display } : {}),
    },
  });
  fs.closeSync(log);
  if (sandboxed) { noteJailPid(botId, child.pid); fs.writeFileSync(jailRanFile(botId), new Date().toISOString(), { mode: 0o600 }); }
  let exited: string | null = null;
  child.once('error', (e) => { exited = `could not run ${env.hermesBin}: ${e.message}`; });
  child.once('exit', (code) => { exited = `the agent stopped while starting (exit ${code}). See ${path.join(home, 'logs', 'gateway.out.log')}`; });
  child.unref();

  // The clock for the start itself stands still while Hermes installs.
  let since = Date.now();
  let sawInstall = false;
  while (Date.now() - since < START_LIMIT_MS && Date.now() < giveUpAt) {
    await new Promise((r) => setTimeout(r, 1000));
    if (installing()) {
      since = Date.now();
      if (!sawInstall) console.log(`[engine] ${name}: Hermes is installing itself in ${hermesRoot(home)}; the first start takes several minutes`);
      sawInstall = true;
    }
    if (exited) return { error: exited, sawInstall };
    if (installing()) continue;
    if (await healthy(url, 1500)) {
      console.log(`[engine] ${name}: gateway up on ${url}`);
      return { error: null, sawInstall };
    }
  }
  // Without a pid on file the next try could not find this one, and would start a second beside it.
  if (!gatewayPid(botId)) killSpawned(child.pid);
  return { error: installing() ? INSTALL_TOO_SLOW : 'The agent did not come up within 90 seconds.', sawInstall: false };
}

/** Start (or adopt) the bot's gateway. Safe to call often; concurrent calls share one start. */
function ensureManaged(botId: string): Promise<void> {
  let p = starting.get(botId);
  if (!p) {
    p = startGateway(botId)
      .then(() => { failures.delete(botId); })
      .catch((e: any) => {
        const msg = String(e?.message ?? e);
        failures.set(botId, msg);
        console.warn(`[engine] ${botId}: ${msg}`);
        throw e;
      })
      .finally(() => starting.delete(botId));
    starting.set(botId, p);
  }
  return p;
}

/** Where to send this bot's turns. Starts its gateway if it is not running. */
export async function engineFor(botId: string): Promise<Engine> {
  let kind = engineKind(botId);
  if (!kind) {
    const b = botRow(botId);
    if (!b) throw new Error('bot not found');
    if (b.kind === 'team') throw new Error('A team channel has no agent of its own.');
    kind = assignEngine(botId);
  }
  if (kind === 'primary') return { kind, url: env.hermesUrl, key: primaryKey(), home: env.hermesHome };
  const url = managedUrl(botId);
  if (!macroRouteCurrent(botId) || !grokCurrent(botId) || !(await healthy(url, 1500)) || !managedKey(botId)) await ensureManaged(botId);
  return { kind, url, key: managedKey(botId), home: homeFor(botId) };
}

/** The bot's Hermes home, without starting anything (memory files, sign-in commands). */
export function engineHome(botId: string): string | null {
  const kind = engineKind(botId);
  return kind === 'primary' ? env.hermesHome : kind === 'managed' ? homeFor(botId) : null;
}

/**
 * Hermes can run a private screen of its own for a profile (its "Bot Desktop": an Xvnc display with
 * state in <home>/bot-desktop). While that screen is up, the agent's computer-use tool acts there and
 * not on the screen this app shows (so does its browser tool, unless the config pins it to a Chrome
 * with `browser.cdp_url`), so the user could be watching an idle desktop.
 */
export function ownScreenOn(botId: string): boolean {
  const home = engineHome(botId);
  if (!home) return false;
  const dir = path.join(home, 'bot-desktop');
  try {
    // launcher.pid holds "<pid> <create time>"; the env file appears once the screen is usable.
    const pid = Number(fs.readFileSync(path.join(dir, 'launcher.pid'), 'utf8').trim().split(/\s+/)[0]);
    if (!Number.isInteger(pid) || pid <= 1 || !fs.existsSync(path.join(dir, 'env'))) return false;
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === 'EPERM';
  }
}

/** Ask Hermes to stop that private screen. Hermes refuses while a person is using it; the refusal is passed on. */
export function stopOwnScreen(botId: string): Promise<void> {
  const home = engineHome(botId);
  if (!home) return Promise.reject(new Error('This bot has no agent.'));
  return new Promise((resolve, reject) => {
    execFile(env.hermesBin, ['computer-use', 'screen', 'stop'], { env: { ...process.env, HERMES_HOME: home }, timeout: 60_000 }, (err, stdout, stderr) => {
      if (!ownScreenOn(botId)) return resolve();
      const said = `${stderr || ''}\n${stdout || ''}`.trim().split('\n').filter(Boolean).pop();
      reject(new Error(said || (err ? String(err.message) : 'The screen is still running.')));
    });
  });
}

/** Start the gateway in the background (after creating a bot, or on server start). */
export function provisionEngine(botId: string) {
  if (engineKind(botId) === 'managed') ensureManaged(botId).catch(() => {});
}

/**
 * An account's own sign-ins changed (user-models.ts): restart each of its managed engines so writeHome links the new
 * ones (Hermes reads them as it starts). The restart takes its place in the bot's own queue, so a turn already
 * running finishes first and one queued after it waits for the restart: no turn is ever cut off.
 */
async function refreshAccountEngines(userId: string) {
  const { runInBotQueue } = await import('./agent/loop.js');
  const ids = (db.prepare('SELECT id FROM bots WHERE user_id=?').all(userId) as { id: string }[]).map((b) => b.id)
    .filter((id) => engineKind(id) === 'managed' && fs.existsSync(homeFor(id)));
  for (const id of ids) {
    runInBotQueue(id, () => restartEngine(id)).catch((e) => console.warn('[engine] restart after a sign-in change failed', id, e?.message ?? e));
  }
}
// The computer's own sign-ins (its owner's) are read in place by everything that uses them, and the owner's other
// Hermes engines keep sign-ins of their own, so only another account's engines need restarting to link theirs.
onSignInChange((userId) => { if (!ownsComputer(userId)) void refreshAccountEngines(userId); });

export async function restartEngine(botId: string): Promise<void> {
  if (engineKind(botId) !== 'managed') return;
  await starting.get(botId)?.catch(() => {});
  await stopGateway(botId);
  optionsCache.delete(botId);
  provisionEngine(botId);
}

/**
 * The bot now belongs to another account: its engine lets go of the old one's sign-in (a link to it, or a copy; the
 * sign-in itself stays where it is) and starts again with the new account's.
 */
export async function resetEngineSignIn(botId: string): Promise<void> {
  if (engineKind(botId) !== 'managed') return;
  await starting.get(botId)?.catch(() => {});
  await stopGateway(botId);
  fs.rmSync(path.join(homeFor(botId), 'auth.json'), { force: true });
  optionsCache.delete(botId);
  provisionEngine(botId);
}

/** The bot is gone: stop its gateway and delete its home. The primary agent is left alone. */
export async function removeEngine(botId: string): Promise<void> {
  const home = homeFor(botId);
  if (!fs.existsSync(home)) return;
  await starting.get(botId)?.catch(() => {});
  await stopGateway(botId);
  keys.delete(botId);
  failures.delete(botId);
  optionsCache.delete(botId);
  if (path.resolve(home).startsWith(path.resolve(env.enginesDir) + path.sep)) fs.rmSync(home, { recursive: true, force: true });
  for (const f of [jailPidFile(botId), jailRanFile(botId)]) fs.rmSync(f, { force: true });
}

/** A regular file; not a link or pipe a sandboxed bot may have put in its home. */
const isFile = (f: string) => { try { return fs.lstatSync(f).isFile(); } catch { return false; } };

/**
 * Work only the bot's own gateway starts: jobs on Hermes' schedule, or unfinished tasks on its board. A file that
 * cannot be read counts as work: an engine started for nothing costs memory, one left off would miss a job.
 */
export function hasOwnWork(home: string): boolean {
  try {
    const cron = path.join(home, 'cron', 'jobs.json');
    if (isFile(cron)) {
      const v = JSON.parse(fs.readFileSync(cron, 'utf8'));
      const jobs = Array.isArray(v) ? v : v?.jobs;
      if (!Array.isArray(jobs) || jobs.some((j) => j?.enabled !== false)) return true; // paused and finished ones are disabled
    }
    const board = path.join(home, 'kanban.db');
    if (!isFile(board)) return false;
    const k = new Database(board, { readonly: true, timeout: 500 });
    try { return !!k.prepare("SELECT 1 FROM tasks WHERE status NOT IN ('done','archived') LIMIT 1").get(); } finally { k.close(); }
  } catch { return true; }
}

/**
 * On server start: give older bots an engine, then look after the gateways that are running already (startGateway
 * adopts a good one and replaces one that is out of date or outside its sandbox) and start those with work of their
 * own. The others start with their bot's first turn (engineFor): starting all of them at once after the computer
 * restarts, idle bots included, held everything on it up for minutes.
 */
export async function initEngines(): Promise<void> {
  fs.mkdirSync(env.enginesDir, { recursive: true });
  const bots = db.prepare("SELECT id, is_primary FROM bots WHERE engine IS NULL AND COALESCE(kind,'agent') <> 'team' AND COALESCE(hidden,0)=0 ORDER BY is_primary DESC, created_at ASC").all() as any[];
  for (const b of bots) assignEngine(b.id);
  const managed = db.prepare("SELECT id, engine_port FROM bots WHERE engine='managed'").all() as { id: string; engine_port: number | null }[];
  await Promise.all(managed.map(async ({ id, engine_port }) => {
    if (gatewayPid(id) || hasOwnWork(homeFor(id)) || (engine_port && (await healthy(managedUrl(id))))) provisionEngine(id);
  }));
}

// ---------- what the settings panel shows ----------

/** Providers worth showing even when not signed in. */
const WELL_KNOWN = ['anthropic', 'openai-codex', 'xai-oauth', 'xai', 'openrouter', 'nous', 'gemini', 'openai-api'];

const optionsCache = new Map<string, { at: number; data: any }>();

async function modelOptions(botId: string, e: { url: string; key: string }): Promise<any | null> {
  const hit = optionsCache.get(botId);
  if (hit && Date.now() - hit.at < 15_000) return hit.data;
  try {
    const r = await fetch(`${e.url}/api/model/options`, { headers: e.key ? { Authorization: `Bearer ${e.key}` } : {}, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const data = await r.json();
    optionsCache.set(botId, { at: Date.now(), data });
    return data;
  } catch { return null; }
}

/** Which providers the primary agent (Hermes) is signed in to, by provider id; null when it does not answer. */
export async function primaryProviderAuth(): Promise<Record<string, boolean> | null> {
  // Same cache entry as the primary bot's Engine panel.
  const data = await modelOptions(primaryBotId() ?? '__primary__', { url: env.hermesUrl, key: primaryKey() });
  if (!data) return null;
  const list: any[] = Array.isArray(data?.providers) ? data.providers : [];
  return Object.fromEntries(list.filter((p) => p?.slug).map((p) => [String(p.slug), !!p.authenticated]));
}

/**
 * The Grok models the account's Grok plan can run; empty when its agent does not answer. The computer's owner is signed in
 * through the primary agent, any other account through its own bots' engines, so one of those is asked.
 * That engine may not have been needed yet: it is started, and `wait` holds the answer until it is up (for a minute at most).
 */
export async function grokModelIds(userId: string, { wait = false } = {}): Promise<string[]> {
  let data: any | null = null;
  if (ownsComputer(userId)) data = await modelOptions(primaryBotId() ?? '__primary__', { url: env.hermesUrl, key: primaryKey() });
  else {
    const id = (db.prepare("SELECT id FROM bots WHERE user_id=? AND engine='managed' AND engine_port IS NOT NULL ORDER BY central DESC, is_primary DESC, created_at LIMIT 1").get(userId) as any)?.id;
    const ask = () => modelOptions(id, { url: managedUrl(id), key: managedKey(id) });
    if (id) data = await ask();
    if (id && !data) {
      const started = engineFor(id).catch(() => {});
      if (wait) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([started, new Promise((r) => { timer = setTimeout(r, 60_000); })]);
        clearTimeout(timer);
        data = await ask();
      }
    }
  }
  const p = (Array.isArray(data?.providers) ? data.providers : []).find((x: any) => x?.slug === 'xai-oauth');
  const all = [...(Array.isArray(p?.featured_models) ? p.featured_models : []), ...(Array.isArray(p?.models) ? p.models : [])];
  return [...new Set(all.filter((m: unknown): m is string => typeof m === 'string' && m.length > 0))];
}

/** The provider and model a bot's engine uses when none is picked for the bot, from its settings file. */
export function engineDefault(botId: string): { provider: string | null; model: string | null } | null {
  const home = engineHome(botId);
  if (!home) return null;
  const m = readYaml(path.join(home, 'config.yaml'))?.model;
  if (typeof m === 'string') return { provider: null, model: m };
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
  return { provider: str(m?.provider), model: str(m?.default) };
}

export function toProviders(data: any): EngineProvider[] {
  const list: any[] = Array.isArray(data?.providers) ? data.providers : [];
  const out = list
    .filter((p) => p?.slug && !env.hiddenProviders.includes(String(p.slug).toLowerCase()) && (p.authenticated || WELL_KNOWN.includes(p.slug)))
    .map((p): EngineProvider => {
      // Every model the provider offers, its featured ones first, so the panel can list them all.
      const all = [...(Array.isArray(p.featured_models) ? p.featured_models : []), ...(Array.isArray(p.models) ? p.models : [])];
      const models = [...new Set(all.filter((m: unknown): m is string => typeof m === 'string' && m.length > 0))].slice(0, 500);
      return {
        id: String(p.slug),
        name: p.slug === 'anthropic' ? 'Claude (Anthropic)' : String(p.name ?? p.slug),
        // Hermes lists Anthropic as an API-key provider, yet it can also sign in to a Claude subscription. Offer that until a key is in place.
        kind: String(p.auth_type ?? '').includes('oauth') || (p.slug === 'anthropic' && !p.authenticated) ? 'subscription' : 'api_key',
        connected: !!p.authenticated,
        models,
      };
    });
  const rank = (p: EngineProvider) => (p.connected ? 0 : 1) * 100 + (WELL_KNOWN.indexOf(p.id) < 0 ? 50 : WELL_KNOWN.indexOf(p.id));
  return out.sort((a, b) => rank(a) - rank(b));
}

export async function engineInfo(botId: string): Promise<EngineInfo> {
  const b = botRow(botId);
  if (!b) throw new Error('bot not found');
  const kind = engineKind(botId);
  const base: EngineInfo = { botId, profile: kind === 'primary' ? 'default' : botId, status: 'stopped', error: null, model: b.model ?? null, provider: b.provider ?? null, version: null, providers: [], ownScreen: kind ? ownScreenOn(botId) : false };
  if (!kind) return { ...base, status: 'error', error: 'This bot has no agent.' };

  let e: { url: string; key: string };
  if (kind === 'primary') e = { url: env.hermesUrl, key: primaryKey() };
  else {
    if (!b.engine_port) return { ...base, status: 'error', error: 'No port assigned.' };
    e = { url: managedUrl(botId), key: managedKey(botId) };
  }

  const health = await healthy(e.url);
  if (!health) {
    if (kind === 'primary') return { ...base, status: 'error', error: `The agent at ${env.hermesUrl} is not answering.` };
    if (starting.has(botId)) return { ...base, status: 'starting' };
    const failed = failures.get(botId);
    if (failed) return { ...base, status: 'error', error: failed };
    provisionEngine(botId);
    return { ...base, status: 'starting' };
  }
  if (kind === 'managed' && starting.has(botId)) return { ...base, status: 'starting' };

  const data = await modelOptions(botId, e);
  // The computer's Grok sign-in is open to every bot of its owner: one picked for Grok is linked to it on its next start.
  const grokOn = ownsComputer(b.user_id) && signedIn(b.user_id, 'grok');
  return {
    ...base,
    status: 'ready',
    version: typeof health.version === 'string' && health.version !== 'unknown' ? health.version : null,
    model: b.model ?? data?.model ?? null,
    provider: b.provider ?? data?.provider ?? null,
    providers: toProviders(data).map((p) => (grokOn && p.id === 'xai-oauth' ? { ...p, connected: true } : p)),
  };
}

/** After a sign-in the provider list changes; drop what we remembered. */
export function forgetEngineOptions(botId: string) { optionsCache.delete(botId); }
