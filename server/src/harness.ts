import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { env } from './env.js';
import { profile } from './profile.js';
import { displayFor } from './box.js';
import { db } from './db.js';
import { engineKind, mcpToken } from './engine.js';
import { ownsComputer } from './computer-owner.js';
import { useAccountGithub } from './account-github.js';
import { accountSignInDirs, linkHarnessSignIns, onSignInChange, signedIn } from './user-models.js';
import { accountGhDir } from './account-github.js';
import { botHqPaths, botNet, chownTree, engineJailSpec, jailCommand, jailXDir, removeEscapingLinks, type JailSpec } from './sandbox.js';
import { accountSandboxed } from './screen-jail.js';
import { cdpPortFor } from './desk.js';
import { jailCommon } from './engine.js';
import { geminiCredsFile, geminiDir, selectGeminiAuth } from './gemini-login.js';
import { HARNESS_KEY_VARS, HARNESS_PROVIDERS, accountKeys, hasKey, harnessKeyEnv, onAccountKeyChange } from './account-keys.js';
import { computerOllamaKey, keysStamp } from './provider-keys.js';
import { ensureOllamaHarness, ollamaHarnessEnv } from './harness-ollama.js';
import { bareOllamaModel, defaultHarnessModel, isOllamaModel, mergeOllamaModels, wantsOllama } from './ollama-models.js';

/**
 * Harnesses: the agent program that runs a bot's turns. Hermes is the built-in one (agent/loop.ts
 * talks to its gateway). The others speak ACP, the Agent Client Protocol: JSON-RPC over the stdio of
 * an adapter process. This file runs that conversation and turns the agent's updates into the same
 * events Hermes streams, so the turn loop treats every harness alike.
 */

export type HarnessId = 'hermes' | 'codex' | 'claude-code' | 'pi' | 'opencode' | 'deepseek' | 'gemini';

interface HarnessDef { id: HarnessId; name: string; subscription: string; command?: string[] }

export const HARNESSES: HarnessDef[] = [
  { id: 'hermes', name: 'Hermes', subscription: 'Any provider set in its Engine panel' },
  { id: 'codex', name: 'Codex', subscription: 'ChatGPT', command: ['codex-acp'] },
  { id: 'claude-code', name: 'Claude Code', subscription: 'Claude', command: ['claude-agent-acp'] },
  { id: 'pi', name: 'Pi', subscription: 'Its own providers', command: ['pi-acp'] },
  { id: 'opencode', name: 'OpenCode', subscription: 'Its own providers', command: ['opencode', 'acp'] },
  { id: 'deepseek', name: 'DeepSeek Harness', subscription: 'Its own providers', command: ['dsh', '--profile', 'acp'] },
  { id: 'gemini', name: 'Gemini CLI', subscription: 'Google', command: ['gemini', '--acp'] },
];

export const isHarnessId = (v: unknown): v is HarnessId => HARNESSES.some((h) => h.id === v);

/** Turned off on this server (HIDDEN_HARNESSES): not offered in the picker, and no bot may switch to it. */
export const harnessHidden = (id: string) => env.hiddenHarnesses.includes(id.trim().toLowerCase());

/** The harnesses the picker offers. */
export const visibleHarnesses = () => HARNESSES.filter((h) => !harnessHidden(h.id));

/** Why a bot on `current` may not switch to `next`, or null when it may. Staying on a hidden harness is allowed. */
export function harnessSwitchRefusal(current: string, next: HarnessId): string | null {
  if (next === current || !harnessHidden(next)) return null;
  return `${HARNESSES.find((h) => h.id === next)!.name} is turned off on this server.`;
}

/**
 * Why a bot of `userId` may not run on `next`, or null when it may. The computer's own subscriptions and keys are its
 * owner's, so another account's bots run a harness only on what the account brings: its own Claude or ChatGPT sign-in,
 * its own API keys (Settings → Subscriptions), or OpenCode's free models. Without, they stay on Hermes with the free
 * open-weight model.
 */
export function harnessRefusalFor(userId: string, next: HarnessId): string | null {
  if (next === 'hermes' || ownsComputer(userId)) return null;
  const name = HARNESSES.find((h) => h.id === next)!.name;
  // Per-bot homes keep the owner's sign-ins out. Shared mode still isolates those homes now, but
  // outside accounts stay on Hermes there because that mode historically exposed the owner's plans.
  if (BOT_HOME_MODE === 'shared') return `${name} would run on this computer owner’s subscription, so Bots in this workspace run on Hermes with the free open-weight model.`;
  if (next === 'opencode') return null; // its free models, or the account's own keys
  if (next === 'claude-code' && signedIn(userId, 'claude')) return null;
  if (next === 'codex' && signedIn(userId, 'codex')) return null;
  if (next === 'gemini' && signedIn(userId, 'gemini')) return null;
  if ((HARNESS_PROVIDERS[next] ?? []).some((id) => hasKey(userId, id))) return null;
  const need = next === 'claude-code' ? 'Sign in to your own Claude, add an Anthropic API key, or add an Ollama Cloud API key,'
    : next === 'codex' ? 'Sign in to your own ChatGPT, add an OpenAI API key, or add an Ollama Cloud API key,'
    : next === 'deepseek' ? 'Add a DeepSeek, OpenRouter or Ollama Cloud API key'
    : next === 'gemini' ? 'Sign in with Google, or add a Gemini API key,'
    : 'Add an API key (Anthropic, OpenAI, Gemini, xAI, OpenRouter, DeepSeek or Ollama Cloud)';
  return `${name} needs a model plan of your own: this computer owner’s stays theirs. ${need} under Settings → Subscriptions to use it.`;
}

/**
 * The harness a turn may start. A stored ACP choice this account cannot run falls back to Hermes,
 * including a bot saved on that harness before the account lost the plan, or before shared mode
 * began keeping outside accounts on Hermes.
 */
export function harnessForTurn(userId: string, stored: unknown): { harness: HarnessId; refusal: string | null } {
  const harness = isHarnessId(stored) ? stored : 'hermes';
  const refusal = harness === 'hermes' ? null : harnessRefusalFor(userId, harness);
  return refusal ? { harness: 'hermes', refusal } : { harness, refusal: null };
}

/** The account a bot belongs to, when that account does not own the computer. */
function outsideOwner(botId: string): string | null {
  const owner = (db.prepare('SELECT user_id FROM bots WHERE id=?').get(botId) as { user_id?: string } | undefined)?.user_id;
  return owner && !ownsComputer(owner) ? owner : null;
}

const installed = new Map<string, boolean>();
/** Whether the harness's program is on this machine (Hermes always is: it runs the bots). */
export function harnessInstalled(h: HarnessDef): boolean {
  if (!h.command) return true;
  const bin = h.command[0];
  if (!installed.has(bin)) installed.set(bin, spawnSync('sh', ['-c', `command -v ${bin}`], { stdio: 'ignore' }).status === 0);
  return installed.get(bin)!;
}

export interface HarnessEvent { type: string; data: any }

// ---------- one ACP agent process per bot ----------

interface Session { id: string; conversation: string; info: any; defaultModel: string | null; applied: { model: string | null; effort: string | null } }
interface Agent { child: ChildProcess; botId: string; harness: HarnessId; nextId: number; waiting: Map<number, (m: any) => void>; session: Session | null; onUpdate: ((u: any) => void) | null; dead: boolean; stamp: string }

const agents = new Map<string, Agent>();

/**
 * One subscription serves every bot on that harness, and the plans meter how many sessions may run at once
 * (a third Claude Code session on one plan is the classic "it just hangs"). A turn waits for a slot instead
 * of failing, so the queue shows up as a slow turn rather than an error nobody can read.
 * BH_MAX_CONCURRENT_<HARNESS> overrides per harness; BH_MAX_CONCURRENT sets every harness. 0 = no cap.
 */
const TURN_LIMIT = (id: HarnessId): number => {
  const raw = process.env[`BH_MAX_CONCURRENT_${id.toUpperCase()}`] ?? process.env.BH_MAX_CONCURRENT ?? '2';
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};
const turnSlots = new Map<HarnessId, { active: number; waiters: (() => void)[] }>();

/** Runs `fn` once this harness has a free turn slot. An aborted turn gives its place back. */
export async function withTurnSlot<T>(id: HarnessId, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  const limit = TURN_LIMIT(id);
  if (limit === 0) return fn();
  let slot = turnSlots.get(id);
  if (!slot) turnSlots.set(id, (slot = { active: 0, waiters: [] }));
  while (slot.active >= limit) {
    const parked = slot;
    await new Promise<void>((resolve) => {
      const wake = () => { signal.removeEventListener('abort', onAbort); resolve(); };
      const onAbort = () => {
        const i = parked.waiters.indexOf(wake);
        if (i >= 0) parked.waiters.splice(i, 1);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      parked.waiters.push(wake);
    });
    if (signal.aborted) throw new Error('interrupted');
  }
  slot.active++;
  try {
    return await fn();
  } finally {
    slot.active--;
    // The waiter re-checks the cap when it wakes and takes the slot itself; counting it here would
    // count one turn twice and shrink the cap by one per turn.
    slot.waiters.shift()?.();
  }
}
/** Bots being deleted: no harness may start for them again. */
const retired = new Set<string>();
/**
 * Where ACP harness turns run, on this server's own machine: <root>/<botId>, homes in <root>/.homes. When this
 * machine is the bots' computer it is their Library (env.onBox). Off the box (Orgo, Agent37) it is on this server's
 * disk: under DATA_DIR when set, else under this server's own home (/root on a root install, /home/node when Bot HQ
 * runs as `node`).
 */
export const LIB_ROOT = env.localBox ? env.onBox.files : profile.legacy ? `${os.homedir()}/grokbot/files` : profile.paths.files;

function send(a: Agent, msg: object) { a.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`); }

function call(a: Agent, method: string, params: object): Promise<any> {
  return new Promise((resolve, reject) => {
    if (a.dead) return reject(new Error('the harness stopped'));
    const id = a.nextId++;
    a.waiting.set(id, (m) => (m.error ? reject(new Error(String(m.error.message ?? 'harness error'))) : resolve(m.result)));
    send(a, { id, method, params });
  });
}

/** The agent asks something of us. */
async function answer(a: Agent, m: any) {
  if (m.method === 'session/request_permission') return permission(a, m);
  send(a, { id: m.id, error: { code: -32601, message: `${m.method} is not offered by this client` } });
}

/**
 * How a harness's permission request is answered. `ask` puts it in the conversation as an approval
 * card and waits, the same way the MCP tools do, and a standing "always allow" for that user and
 * kind answers it without a card. `allow` is the old behaviour, where every request was granted;
 * `deny` refuses everything, for a bot that should not touch its machine at all.
 */
const permissionMode = (): 'ask' | 'allow' | 'deny' => {
  const v = String(process.env.BH_HARNESS_PERMISSIONS ?? 'ask').toLowerCase();
  return v === 'allow' || v === 'deny' ? v : 'ask';
};

async function permission(a: Agent, m: any) {
  const opts: any[] = Array.isArray(m.params?.options) ? m.params.options : [];
  const allowPick = opts.find((o) => o.kind === 'allow_once') ?? opts.find((o) => String(o.kind).startsWith('allow'));
  const denyPick = opts.find((o) => o.kind === 'reject_once') ?? opts.find((o) => String(o.kind).startsWith('reject'));
  const reply = (pick: any) =>
    send(a, { id: m.id, result: { outcome: pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } } });

  const mode = permissionMode();
  const call = m.params?.toolCall ?? {};
  const kind = String(call.kind ?? 'other');
  const key = `harness:${kind}`;
  const title = String(call.title ?? kind);

  const { audit } = await import('./lib/telemetry.js');
  const owner = () => (db.prepare('SELECT user_id FROM bots WHERE id=?').get(a.botId) as any)?.user_id ?? null;
  const record = (outcome: string, why: string) =>
    audit({ userId: owner(), botId: a.botId, actor: `harness:${a.harness}`, action: 'harness.permission', target: key, outcome, detail: { why, title, locations: call.locations } });
  if (mode === 'allow') { record('allow', 'mode=allow'); return reply(allowPick); }
  if (mode === 'deny') { record('deny', 'mode=deny'); return reply(denyPick); }

  try {
    const userId = (db.prepare('SELECT user_id FROM bots WHERE id=?').get(a.botId) as any)?.user_id;
    if (!userId) { record('deny', 'no owner'); return reply(denyPick); }
    const standing = db.prepare("SELECT 1 FROM policies WHERE user_id=? AND tool=? AND mode='always_allow'").get(userId, key);
    if (standing) { record('allow', 'always allow'); return reply(allowPick); }
    const { requestApproval } = await import('./agent/loop.js');
    const decision = await requestApproval(
      { userId, botId: a.botId },
      { key, title: `harness: ${title}` },
      call.rawInput ?? { title, kind, locations: call.locations },
      null,
    );
    record(decision, 'asked');
    reply(decision === 'allow' ? allowPick : denyPick);
  } catch {
    record('deny', 'error');
    reply(denyPick);
  }
}

/**
 * Per-bot home and tool config dirs. Default `isolated`: every bot gets its own HOME, CODEX_HOME,
 * CLAUDE_CONFIG_DIR and PI_CODING_AGENT_DIR under BH_HOME_ROOT, and the shared config dirs are
 * symlinked in rather than copied, so a sign-in done once keeps working (and rotating it updates
 * every bot). `shared` still isolates each bot’s writable config, so an Ollama default cannot
 * rewrite the owner’s live files; outside accounts stay on Hermes in that mode.
 */
const BOT_HOME_MODE = (process.env.BH_BOT_HOME ?? 'isolated').toLowerCase();
const HOME_ROOT = process.env.BH_HOME_ROOT ?? `${LIB_ROOT}/.homes`;
const SHARED_CONFIG = {
  codex: process.env.CODEX_HOME ?? `${os.homedir()}/.codex`,
  claude: process.env.CLAUDE_CONFIG_DIR ?? `${os.homedir()}/.claude`,
  pi: process.env.PI_CODING_AGENT_DIR ?? `${os.homedir()}/.pi/agent`,
  gemini: geminiDir(process.env.GEMINI_CLI_HOME || os.homedir()),
  claudeJson: `${os.homedir()}/.claude.json`,
};
/** What stays shared per tool: the sign-in, the model list, the skills. Everything else is per-bot. */
function sharedLinks(dirs: Record<string, string>): [to: string, from: string][] {
  return [
    [`${dirs.CODEX_HOME}/auth.json`, `${SHARED_CONFIG.codex}/auth.json`],
    [`${dirs.CODEX_HOME}/config.toml`, `${SHARED_CONFIG.codex}/config.toml`],
    [`${dirs.CODEX_HOME}/skills`, `${SHARED_CONFIG.codex}/skills`],
    [`${dirs.CLAUDE_CONFIG_DIR}/.claude.json`, SHARED_CONFIG.claudeJson],
    [`${dirs.CLAUDE_CONFIG_DIR}/.credentials.json`, `${SHARED_CONFIG.claude}/.credentials.json`],
    [`${dirs.CLAUDE_CONFIG_DIR}/settings.json`, `${SHARED_CONFIG.claude}/settings.json`],
    [`${dirs.CLAUDE_CONFIG_DIR}/skills`, `${SHARED_CONFIG.claude}/skills`],
    [`${dirs.CLAUDE_CONFIG_DIR}/plugins`, `${SHARED_CONFIG.claude}/plugins`],
    [`${dirs.CLAUDE_CONFIG_DIR}/policy-limits.json`, `${SHARED_CONFIG.claude}/policy-limits.json`],
    [`${dirs.PI_CODING_AGENT_DIR}/auth.json`, `${SHARED_CONFIG.pi}/auth.json`],
    [`${dirs.PI_CODING_AGENT_DIR}/models.json`, `${SHARED_CONFIG.pi}/models.json`],
    [`${dirs.PI_CODING_AGENT_DIR}/models-store.json`, `${SHARED_CONFIG.pi}/models-store.json`],
    [`${dirs.PI_CODING_AGENT_DIR}/settings.json`, `${SHARED_CONFIG.pi}/settings.json`],
    [`${dirs.PI_CODING_AGENT_DIR}/skills`, `${SHARED_CONFIG.pi}/skills`],
    [geminiCredsFile(dirs.GEMINI_CLI_HOME), `${SHARED_CONFIG.gemini}/oauth_creds.json`],
    [`${geminiDir(dirs.GEMINI_CLI_HOME)}/google_accounts.json`, `${SHARED_CONFIG.gemini}/google_accounts.json`],
    // Identity, not config: a bot that cannot see these cannot push or sign a commit, and it could
    // see them anyway when HOME was the server's own (the behaviour this replaces).
    [`${dirs.HOME}/.gitconfig`, `${os.homedir()}/.gitconfig`],
    [`${dirs.HOME}/.git-credentials`, `${os.homedir()}/.git-credentials`],
    [`${dirs.HOME}/.ssh`, `${os.homedir()}/.ssh`],
    [`${dirs.HOME}/.config/gh`, `${os.homedir()}/.config/gh`],
  ];
}

/** What a bot of another account may still share: no credentials live in these. */
const SHAREABLE = /\/(skills|plugins)$/;

/**
 * The env a bot's harness processes get for home and config. Bots must not share these: a harness
 * turn can read anything in its own config dir, including another bot's transcripts. Credentials are
 * symlinked from the shared dirs, so one sign-in still serves every bot.
 */
export function botEnvDirs(botId: string, account?: string | null): Record<string, string> {
  // Shared mode used to return the owner's live dirs. Ollama defaults are written into those
  // files, so every bot — including a model-list process — still gets its own home and a copy
  // of any linked shared config (materialize in harness-ollama.ts).
  const root = `${HOME_ROOT}/${botId}`;
  const home = `${root}/home`;
  const dirs: Record<string, string> = {
    HOME: home,
    XDG_CONFIG_HOME: `${home}/.config`,
    XDG_CACHE_HOME: `${home}/.cache`,
    XDG_DATA_HOME: `${home}/.local/share`,
    XDG_RUNTIME_DIR: `${home}/.run`,
    CODEX_HOME: `${root}/codex`,
    CLAUDE_CONFIG_DIR: `${root}/claude`,
    PI_CODING_AGENT_DIR: `${root}/pi`,
    // Gemini CLI keeps its folder at $GEMINI_CLI_HOME/.gemini.
    GEMINI_CLI_HOME: `${root}/gemini`,
    DSH_HOME: `${root}/dsh`,
    OPENCODE_CONFIG: `${root}/opencode/opencode.json`,
  };
  // A bot of an account that does not own the computer shares only skills and plugins: no sign-ins, keys or model
  // settings of the owner's, and GitHub is the account's own.
  const outside = account !== undefined ? account : outsideOwner(botId);
  try {
    for (const d of Object.values(dirs)) fs.mkdirSync(d.endsWith('.json') ? path.dirname(d) : d, { recursive: true, mode: 0o700 });
    fs.mkdirSync(`${dirs.HOME}/.config`, { recursive: true, mode: 0o700 });
    fs.mkdirSync(geminiDir(dirs.GEMINI_CLI_HOME), { recursive: true, mode: 0o700 });
    for (const [to, from] of sharedLinks(dirs)) {
      if (outside && !SHAREABLE.test(to)) {
        try { if (fs.lstatSync(to).isSymbolicLink()) fs.unlinkSync(to); } catch { /* not there */ }
        continue;
      }
      if (fs.existsSync(to) || !fs.existsSync(from)) continue;
      fs.symlinkSync(from, to);
    }
    if (outside) { useAccountGithub(dirs.HOME, outside); linkHarnessSignIns(dirs, outside); }
  } catch { /* a missing link costs a sign-in, not the turn */ }
  return dirs;
}

const PASS_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'TERM', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'OPENCODE_CONFIG', 'GEMINI_CLI_HOME', 'DSH_HOME'];

/**
 * Whose plans a harness process runs on: null for the computer's (its owner's bots, and the model lists read for
 * them), else the account (another account's bot, or a model list read for that account).
 */
const accountOf = (botId: string, account?: string | null) => (account !== undefined ? account : outsideOwner(botId));

/**
 * The keys a harness process starts with. Model keys reach a harness only from here (account-keys.ts): the computer's
 * for its owner's bots, the account's own for another account's, so nobody's bot runs on someone else's key.
 */
function keyEnv(account: string | null, harness: HarnessId): Record<string, string> {
  const subscribed = account
    ? { claude: signedIn(account, 'claude'), codex: signedIn(account, 'codex'), gemini: signedIn(account, 'gemini') }
    : { claude: true, codex: true, gemini: fs.existsSync(`${SHARED_CONFIG.gemini}/oauth_creds.json`) };
  return harnessKeyEnv(account, harness, subscribed);
}

/** Changes when the keys or sign-ins a process started with do, so the next turn starts a fresh one that reads them. */
// The owner's sign-ins are the computer's: a change to them counts under OWNER, with the computer's saved keys.
const OWNER = '~owner';
const accountVersions = new Map<string, number>();
const bump = (userId: string) => {
  const who = ownsComputer(userId) ? OWNER : userId;
  accountVersions.set(who, (accountVersions.get(who) ?? 0) + 1);
};
onAccountKeyChange(bump);
onSignInChange(bump);
const stampFor = (account: string | null) => (account ? `a:${account}:${accountVersions.get(account) ?? 0}` : `o:${keysStamp()}:${accountVersions.get(OWNER) ?? 0}`);

/** The Ollama Cloud key this harness may use: the account's own, or the computer's for its owner. Never another account's. */
function ollamaKeyFor(account: string | null): string {
  if (account) return accountKeys(account)['ollama-cloud'] || '';
  return computerOllamaKey();
}

/** A saved Ollama model cannot run after its key is gone: fall back to the harness default. */
function usableHarnessModel(botId: string, model: string | null | undefined, account?: string | null): string | null {
  const saved = model ?? null;
  if (saved && isOllamaModel(saved) && !ollamaKeyFor(accountOf(botId, account))) {
    try { db.prepare('UPDATE bots SET harness_model=NULL WHERE id=? AND harness_model=?').run(botId, saved); } catch { /* a model-list home is not a bot */ }
    return null;
  }
  return saved;
}

/** Keys, sign-ins, and whether this process was started for Ollama or a native model. */
function processStamp(botId: string, harness: HarnessId, account?: string | null): string {
  const who = accountOf(botId, account);
  const saved = usableHarnessModel(botId, (db.prepare('SELECT harness_model FROM bots WHERE id=?').get(botId) as { harness_model?: string | null } | undefined)?.harness_model ?? null, account);
  const useOllama = !!ollamaKeyFor(who) && wantsOllama(harness, saved);
  return `${stampFor(who)}:${useOllama ? 'ollama' : 'native'}:${saved ?? ''}`;
}

function harnessEnv(screenId: string | null, harness: HarnessId, botId: string, account?: string | null, model?: string | null): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of PASS_ENV) if (process.env[k] !== undefined) out[k] = process.env[k];
  for (const k of HARNESS_KEY_VARS) delete out[k];
  delete out.OLLAMA_API_KEY;
  const who = accountOf(botId, account);
  Object.assign(out, keyEnv(who, harness));
  // pi-acp starts `pi` itself; the wrapper adds --approve so the bot's own .pi/mcp.json (which
  // carries the app's hq server) is read without an interactive trust prompt.
  if (harness === 'pi') out.PI_ACP_PI_COMMAND = fileURLToPath(new URL('../scripts/pi-trusted', import.meta.url));
  const dirs = botEnvDirs(botId, account);
  const saved = (db.prepare('SELECT harness_model FROM bots WHERE id=?').get(botId) as { harness_model?: string | null } | undefined)?.harness_model ?? null;
  const want = usableHarnessModel(botId, model !== undefined ? model : saved, account);
  const ollamaKey = ollamaKeyFor(who);
  const useOllama = !!ollamaKey && wantsOllama(harness, want);
  // Register the mix whenever the harness can call Ollama. Point the default at it only when this
  // account has a key, so OpenCode's free models still run for an account that brought none.
  ensureOllamaHarness(harness, {
    HOME: dirs.HOME ?? out.HOME,
    CODEX_HOME: dirs.CODEX_HOME ?? out.CODEX_HOME,
    CLAUDE_CONFIG_DIR: dirs.CLAUDE_CONFIG_DIR ?? out.CLAUDE_CONFIG_DIR,
    PI_CODING_AGENT_DIR: dirs.PI_CODING_AGENT_DIR ?? out.PI_CODING_AGENT_DIR,
    DSH_HOME: dirs.DSH_HOME ?? out.DSH_HOME,
    OPENCODE_CONFIG: dirs.OPENCODE_CONFIG ?? out.OPENCODE_CONFIG,
  }, want, useOllama);
  if (useOllama) Object.assign(out, ollamaHarnessEnv(harness, ollamaKey, want));
  else delete out.OLLAMA_API_KEY;
  if (harness === 'gemini') geminiAuthFor(dirs.GEMINI_CLI_HOME ?? out.GEMINI_CLI_HOME ?? process.env.GEMINI_CLI_HOME ?? os.homedir(), !!out.GEMINI_API_KEY);
  // Its windows and browser land on the bot's own screen.
  return { ...out, ...dirs, DISPLAY: displayFor(screenId), NO_COLOR: '1' };
}

/**
 * How the bot's Gemini CLI signs in: with Google only where a sign-in is really saved in its folder (with Google
 * selected and none saved, Gemini CLI starts a sign-in of its own and would read the app's messages as the code),
 * else with the key it was given, else neither (it then says a key is missing rather than hang).
 */
export function geminiAuthFor(home: string, hasKey: boolean) {
  try { selectGeminiAuth(home, fs.existsSync(geminiCredsFile(home)) ? 'oauth-personal' : hasKey ? 'gemini-api-key' : null); }
  catch { /* the turn reports what Gemini CLI says */ }
}

/**
 * pi-acp prints a startup block (version, skills, extensions) at the start of a session's first
 * prompt, which would land in front of the bot's reply. Pi's project settings in the bot's folder
 * turn it off, leaving the user's own Pi settings alone.
 */
function quietPi(cwd: string) {
  const file = `${cwd}/.pi/settings.json`;
  try {
    let settings: Record<string, unknown> = {};
    try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* none yet */ }
    if (settings.quietStartup === true) return;
    fs.mkdirSync(`${cwd}/.pi`, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...settings, quietStartup: true }, null, 2));
  } catch { /* the banner shows; nothing else depends on it */ }
}

/**
 * Pi's own MCP config for this bot. pi-acp accepts `mcpServers` in session/new but never connects
 * them (it advertises `mcpCapabilities: { http: false, sse: false }`), so Pi is given the app's
 * tools the way Pi reads them: `.pi/mcp.json` in the bot's folder, trusted by the wrapper above.
 */
function piHqConfig(cwd: string, botId: string) {
  const slug = engineKind(botId) === 'primary' ? 'primary' : botId;
  const file = `${cwd}/.pi/mcp.json`;
  const want = {
    mcpServers: {
      hq: {
        url: `${env.mcpBaseUrl}/mcp/${slug}`,
        headers: { Authorization: `Bearer ${mcpToken(slug)}` },
      },
    },
  };
  try {
    fs.mkdirSync(`${cwd}/.pi`, { recursive: true });
    const now = JSON.stringify(want, null, 2);
    let have = '';
    try { have = fs.readFileSync(file, 'utf8'); } catch { /* none yet */ }
    if (have !== now) fs.writeFileSync(file, now);
  } catch { /* Pi runs without the app's tools; the turn still works */ }
}

/**
 * Harnesses that cannot run in the sandbox yet. A bot of an account that does not own the computer is refused these
 * (with JAIL_REFUSED) rather than run them as root. Empty when every harness has been checked to run sandboxed.
 */
export const NO_JAIL_HARNESSES = new Set<HarnessId>((process.env.SANDBOX_NO_HARNESS ?? '').split(',').map((s) => s.trim()).filter(Boolean) as HarnessId[]);
export const JAIL_REFUSED = (name: string) => `${name} cannot run in the sandbox that bots of other accounts run in on this computer yet, so it is not available to this bot. Choose another harness.`;

/**
 * The sandbox a harness of another account's bot runs in (sandbox.ts): as the account's uid, its folder, its harness
 * home and its account's sign-ins writable, the system and the shared skills read-only, and the same network as its
 * engine (its own paths of Bot HQ, its screen's Chrome, the internet through the proxy). Null for the owner's bots.
 */
async function harnessJail(botId: string, cwd: string, screenId: string | null, who: string | null, account?: string | null): Promise<JailSpec | null> {
  if (!who || !accountSandboxed(who)) return null;
  const root = `${HOME_ROOT}/${botId}`;
  fs.mkdirSync(cwd, { recursive: true });
  if (root) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const account0 = [...accountSignInDirs(who), accountGhDir(who)].filter((d) => fs.existsSync(d));
  const mine = [cwd, ...(root ? [root] : []), ...account0];
  const shared = [SHARED_CONFIG.codex, SHARED_CONFIG.claude, SHARED_CONFIG.pi].flatMap((d) => [`${d}/skills`, `${d}/plugins`]).filter((d) => fs.existsSync(d));
  // Bot HQ (root) writes into these next (sign-in links, Pi's settings), and the account's sign-in folders are written
  // by sign-ins: no link of the bot's may lead those writes elsewhere.
  for (const p of mine) await removeEscapingLinks(p, [...mine, ...shared]);
  // Its harness home and sign-in links exist before the spec is made (a path not there yet is left out of the jail).
  botEnvDirs(botId, account);
  const account1 = [...accountSignInDirs(who), accountGhDir(who)].filter((d) => fs.existsSync(d));
  const common = jailCommon();
  const display = screenId ? jailXDir(displayFor(screenId)) : null;
  const spec = engineJailSpec({
    userId: who,
    home: root ?? cwd,
    cwd,
    accountPaths: account1,
    programs: [fileURLToPath(new URL('../scripts/pi-trusted', import.meta.url))],
    pathEnv: common.pathEnv,
    privateRoots: common.privateRoots,
    display: !!display,
    xDir: display,
    extraRo: [...shared, ...common.extraRo],
    extraHide: common.extraHide,
    net: botNet({ hqUrl: env.mcpBaseUrl, hqPaths: botHqPaths(botId), cdpPort: screenId && display ? cdpPortFor(screenId) : null, blocked: common.blocked }),
  });
  // Everything it writes is the account's own from here on.
  for (const p of spec.rw) await chownTree(p, spec.uid, spec.gid);
  return spec;
}

/** `key` names the process in `agents`: the bot's id, or a separate one for a settings check. */
function startAgent(key: string, botId: string, harness: HarnessDef, screenId: string | null, account: string | null | undefined, jail: JailSpec | null): Agent {
  let [cmd, ...args] = harness.command!;
  const cwd = `${LIB_ROOT}/${botId}`;
  fs.mkdirSync(cwd, { recursive: true });
  if (jail && NO_JAIL_HARNESSES.has(harness.id)) throw new Error(JAIL_REFUSED(harness.name));
  if (harness.id === 'pi') { quietPi(cwd); piHqConfig(cwd, botId); }
  const harnessEnvNow = harnessEnv(screenId, harness.id, botId, account);
  if (jail) {
    ({ command: cmd, args } = jailCommand(jail, [cmd, ...args], process.env.SANDBOX_PYTHON || 'python3'));
    harnessEnvNow.USER = 'bot';
  }
  const child = spawn(cmd, args, {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    // Its own process group, so stopping it also stops what it started (Codex runs a helper process).
    detached: true,
    env: harnessEnvNow,
  });
  const a: Agent = { child, botId, harness: harness.id, nextId: 1, waiting: new Map(), session: null, onUpdate: null, dead: false, stamp: processStamp(botId, harness.id, account) };
  let buf = '';
  child.stdout?.on('data', (d: Buffer) => {
    buf += d.toString('utf8');
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let m: any;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.id !== undefined && !m.method && a.waiting.has(m.id)) { a.waiting.get(m.id)!(m); a.waiting.delete(m.id); }
      else if (m.method === 'session/update') a.onUpdate?.(m.params?.update);
      else if (m.method && m.id !== undefined) void answer(a, m).catch(() => { /* the harness gets no reply; the turn fails, the server stays up */ });
    }
  });
  child.stderr?.on('data', () => { /* adapters log here; not ours to show */ });
  const gone = () => {
    a.dead = true;
    for (const w of a.waiting.values()) w({ error: { message: 'the harness stopped' } });
    a.waiting.clear();
    if (agents.get(key) === a) agents.delete(key);
  };
  child.on('exit', gone);
  child.on('error', gone);
  return a;
}

/** Starts in progress, by key: preparing a sandbox takes a while, and two turns must not start two processes. */
const startingAgents = new Map<string, Promise<Agent>>();

async function agentFor(key: string, botId: string, harness: HarnessDef, screenId: string | null, account?: string | null): Promise<Agent> {
  if (retired.has(botId)) throw new Error('this Bot is being removed');
  const pending = startingAgents.get(key);
  if (pending) return pending;
  const have = agents.get(key);
  // A process started before a key or sign-in changed still holds the old ones: the next turn starts a fresh one.
  if (have && !have.dead && have.harness === harness.id && have.stamp === processStamp(botId, harness.id, account)) return have;
  if (have) stopHarness(key);
  const p = (async () => {
    // A bot of another account's: its sandbox is prepared first (asynchronously: its folders can be large).
    const jail = await harnessJail(botId, `${LIB_ROOT}/${botId}`, screenId, accountOf(botId, account), account);
    if (retired.has(botId)) throw new Error('this Bot is being removed');
    const a = startAgent(key, botId, harness, screenId, account, jail);
    agents.set(key, a);
    await call(a, 'initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    return a;
  })().finally(() => startingAgents.delete(key));
  startingAgents.set(key, p);
  return p;
}

/** The bot is being deleted: stop its harness and never start one for it again. */
export function retireHarness(botId: string) {
  retired.add(botId);
  stopHarness(botId);
  stopHarness(checkKey(botId));
}

/** The process a settings check runs in, apart from the bot's own conversation. */
const checkKey = (botId: string) => `${botId}~check`;

export interface HarnessModels { models: { value: string; name: string }[]; current: string | null }
/** By `harness:account`, the account being `owner` for the computer's own plans. */
const modelLists = new Map<string, { at: number; stamp: string; data: HarnessModels }>();
const modelListing = new Map<string, Promise<HarnessModels>>();
const MODEL_LIST_TTL = 10 * 60_000;

/**
 * The models a harness offers to bots of `userId`, as it lists them when a session starts: with the computer's
 * sign-ins and keys for its owner, with the account's own for another account. Read from a short-lived process of
 * its own (no bot, no tools) and kept for ten minutes, or until that account's keys or sign-ins change.
 */
export function harnessModels(harness: HarnessId, userId?: string): Promise<HarnessModels> {
  const account = userId && !ownsComputer(userId) ? userId : null;
  const cacheKey = `${harness}:${account ?? 'owner'}`;
  // A list read before a key or sign-in changed is stale at once, the owner's (the computer's) included.
  const stamp = stampFor(account);
  const hit = modelLists.get(cacheKey);
  if (hit && hit.stamp === stamp && Date.now() - hit.at < MODEL_LIST_TTL) return Promise.resolve(hit.data);
  const going = modelListing.get(cacheKey);
  if (going) return going;
  const p = (async () => {
    const def = HARNESSES.find((h) => h.id === harness);
    if (!def?.command) return { models: [], current: null };
    if (!harnessInstalled(def)) throw new Error(`${def.name} is not installed on the computer`);
    const key = `~models~${cacheKey}`;
    const home = account ? `_models-${account}` : '_models';
    const timer = setTimeout(() => stopHarness(key), 60_000);
    try {
      const a = await agentFor(key, home, def, null, account);
      const r = await call(a, 'session/new', { cwd: `${LIB_ROOT}/${home}`, mcpServers: [] });
      const c = choicesOf(r, MODEL_OPTION);
      const data: HarnessModels = mergeOllamaModels(harness, c?.values ?? [], c?.option.currentValue ?? null, !!ollamaKeyFor(account));
      modelLists.set(cacheKey, { at: Date.now(), stamp, data });
      return data;
    } finally {
      clearTimeout(timer);
      stopHarness(key);
    }
  })().finally(() => modelListing.delete(cacheKey));
  modelListing.set(cacheKey, p);
  return p;
}

/** Stop the bot's harness process (harness changed, new chat). Its next turn starts a fresh one. */
export function stopHarness(botId: string) {
  const a = agents.get(botId);
  if (!a) return;
  agents.delete(botId);
  try { if (a.child.pid) process.kill(-a.child.pid, 'SIGTERM'); else a.child.kill('SIGTERM'); } catch { /* already gone */ }
}

/**
 * The app's tools for this bot, as an MCP server the harness connects to.
 *
 * pi-acp's session/new schema wants `{ type, id, url, headers, env }` on every entry and rejects a
 * stdio one, so Pi gets the same http server with the fields its schema requires.
 */
function hqTools(botId: string, harness?: HarnessId) {
  const slug = engineKind(botId) === 'primary' ? 'primary' : botId;
  const url = `${env.mcpBaseUrl}/mcp/${slug}`;
  const auth = `Bearer ${mcpToken(slug)}`;
  // pi-acp accepts an entry here but never connects it (mcpCapabilities http:false), so Pi is given
  // the app's tools through its own .pi/mcp.json instead (piHqConfig) and handed nothing here.
  if (harness === 'pi') return [];
  return [{ type: 'http', name: 'hq', url, headers: [{ name: 'Authorization', value: auth }] }];
}

/** ACP tool kinds that are the agent thinking or checking itself, not a step worth a row. */
const QUIET_KINDS = new Set(['think', 'switch_mode']);

/**
 * Settings a harness offers per session, applied when it has them:
 *  - a full-access mode (Codex: agent-full-access). Its sandbox cannot start inside the computer's own
 *    sandbox, so every command would fail once before running unsandboxed; Hermes' tools run with
 *    the same access.
 *  - the bot's model and reasoning effort, when the harness has those options and the values.
 */
async function setUpSession(a: Agent, sessionId: string, session: any, want: Wanted): Promise<Applied> {
  const modes: any[] = Array.isArray(session?.modes?.availableModes) ? session.modes.availableModes : [];
  const full = modes.find((m) => /full[-_]?access/i.test(String(m?.id ?? '')));
  if (full && session?.modes?.currentModeId !== full.id) await call(a, 'session/set_mode', { sessionId, modeId: full.id }).catch(() => {});
  return applySettings(a, sessionId, session, want, { model: null, effort: null });
}

interface Wanted { model?: string | null; effort?: string }
interface Applied { model: string | null; effort: string | null }

/**
 * Session settings by what they are, not their name: harnesses call effort reasoning_effort (Codex),
 * effort (Claude Code) or thought_level (Pi), but all mark it with the thought_level category.
 */
const MODEL_OPTION = (o: any) => o?.category === 'model' || o?.id === 'model';
const EFFORT_OPTION = (o: any) => o?.category === 'thought_level' || o?.id === 'reasoning_effort';

/** A session's choices for a setting, as values and the names the harness gives them. */
function choicesOf(session: any, which: (o: any) => boolean): { option: any; values: { value: string; name: string }[] } | null {
  const options: any[] = Array.isArray(session?.configOptions) ? session.configOptions : [];
  const option = options.find(which);
  if (!option) return which === MODEL_OPTION ? legacyModels(session) : null;
  const values = (Array.isArray(option.options) ? option.options : [])
    .map((x: any) => ({ value: String(x?.value ?? x?.id ?? ''), name: String(x?.name ?? x?.value ?? x?.id ?? '') }))
    .filter((x: { value: string }) => x.value);
  return { option, values };
}

/**
 * Models in the older ACP shape (Gemini CLI): `models.availableModels` and `currentModelId`, changed with
 * session/set_model, as the same choice the newer config options give.
 */
function legacyModels(session: any): { option: any; values: { value: string; name: string }[] } | null {
  const list: any[] = Array.isArray(session?.models?.availableModels) ? session.models.availableModels : [];
  const values = list.map((m: any) => ({ value: String(m?.modelId ?? ''), name: String(m?.name ?? m?.modelId ?? '') })).filter((m) => m.value);
  if (!values.length) return null;
  return { option: { id: 'model', legacy: true, currentValue: session.models.currentModelId ?? null }, values };
}

/** The harness's own id for `want`, including an Ollama model listed under another prefix. */
function offeredModel(c: { values: { value: string }[] } | null, want: string | null | undefined): string | null {
  if (!want || !c) return null;
  if (c.values.some((v) => v.value === want)) return want;
  if (!isOllamaModel(want)) return null;
  const bare = bareOllamaModel(want);
  return c.values.find((v) => bareOllamaModel(v.value) === bare)?.value ?? null;
}

/** Set one session option to `want` if the harness offers that value and it differs from what is set. */
async function applyOption(a: Agent, sessionId: string, session: any, which: (o: any) => boolean, want: string | null | undefined, current: string | null): Promise<string | null> {
  const c = choicesOf(session, which);
  const now = current ?? c?.option.currentValue ?? null;
  const resolved = offeredModel(c, want);
  if (!resolved || !c || now === resolved) return now === resolved ? resolved : now;
  if (c.option.legacy) {
    const ok = await call(a, 'session/set_model', { sessionId, modelId: resolved }).then(() => { if (session?.models) session.models.currentModelId = resolved; return true; }, () => false);
    return ok ? resolved : now;
  }
  const ok = await call(a, 'session/set_config_option', { sessionId, configId: c.option.id, value: resolved }).then((res) => {
    // The answer carries the session's options as they are now (a new model can bring other effort levels).
    if (Array.isArray(res?.configOptions) && session) session.configOptions = res.configOptions;
    return true;
  }, () => false);
  return ok ? resolved : now;
}

/** The bot's model, then its effort (a model change can reset the effort choices). */
async function applySettings(a: Agent, sessionId: string, session: any, want: Wanted, now: Applied): Promise<Applied> {
  const model = await applyOption(a, sessionId, session, MODEL_OPTION, want.model, now.model);
  const effort = await applyOption(a, sessionId, session, EFFORT_OPTION, want.effort, now.effort);
  return { model, effort };
}

/** ACP tool kinds as the names the app already labels (see agent/tools.ts activityFor). */
const KIND_NAMES: Record<string, string> = { execute: 'terminal', edit: 'write_file', delete: 'write_file', move: 'write_file', read: 'read_file', search: 'search_files', fetch: 'web_extract' };

/** A call to one of the app's own tools keeps the name the app knows it by (mcp_hq_<tool>). */
function toolName(u: any): string {
  const input = u?.rawInput && typeof u.rawInput === 'object' ? u.rawInput : {};
  const server = input.server ?? input.server_name ?? input.mcp_server;
  const tool = input.tool ?? input.tool_name ?? input.name;
  if (server === 'hq' && typeof tool === 'string') return `mcp_hq_${tool}`;
  const title = typeof u?.title === 'string' ? u.title : '';
  const m = /^(?:mcp__)?hq(?:__|\.|\/|: ?)([A-Za-z0-9_]+)/.exec(title);
  if (m) return `mcp_hq_${m[1]}`;
  return KIND_NAMES[u?.kind] ?? 'tool';
}

function outputText(u: any): string {
  const raw = u?.rawOutput;
  if (raw && typeof raw === 'object') {
    if (typeof raw.formatted_output === 'string') return raw.formatted_output;
    if (typeof raw.output === 'string') return raw.output;
  }
  const parts: any[] = Array.isArray(u?.content) ? u.content : [];
  return parts.map((p) => p?.content?.text ?? p?.text ?? '').join('');
}

/**
 * Run one turn on an ACP harness. Yields Responses-API-shaped events (output_text deltas,
 * function_call items and their outputs) for agent/loop.ts.
 *
 * `instructions` go in front of the first prompt of each conversation, as ACP has no system prompt.
 */
export async function* harnessTurn(opts: {
  botId: string; harness: HarnessId; screenId: string | null; conversation: string; input: string; instructions: string; effort?: string; signal: AbortSignal;
  /** The model picked for this harness; null keeps the harness's own default. */
  model?: string | null;
  /** A settings check: its own process, without the app's tools, stopped when the turn ends. */
  check?: boolean;
  /** Run in a process of its own under this name (with the app's tools), stopped when the turn ends: the wiki's task tests. */
  isolate?: string;
}): AsyncGenerator<HarnessEvent> {
  const def = HARNESSES.find((h) => h.id === opts.harness);
  if (!def?.command) throw new Error(`${opts.harness} is not an ACP harness`);
  const userId = (db.prepare('SELECT user_id FROM bots WHERE id=?').get(opts.botId) as { user_id?: string } | undefined)?.user_id;
  const refused = userId ? harnessRefusalFor(userId, opts.harness) : null;
  if (refused) throw new Error(refused);
  if (!harnessInstalled(def)) throw new Error(`${def.name} is not installed on the computer`);
  const apart = opts.check || !!opts.isolate;
  const key = opts.check ? checkKey(opts.botId) : opts.isolate ? `${opts.botId}~${opts.isolate}` : opts.botId;
  if (apart) stopHarness(key); // every check starts clean, with the settings saved now
  let a = await agentFor(key, opts.botId, def, opts.screenId);
  // One conversation per process: a New chat starts a fresh one, so old sessions never pile up.
  if (a.session && a.session.conversation !== opts.conversation) {
    stopHarness(key);
    a = await agentFor(key, opts.botId, def, opts.screenId);
  }
  if (opts.signal.aborted) { if (apart) stopHarness(key); throw new Error('interrupted'); }
  try { yield* runPrompt(a, def, opts); } finally { if (apart) stopHarness(key); }
}

async function* runPrompt(a: Agent, def: HarnessDef, opts: {
  botId: string; conversation: string; input: string; instructions: string; effort?: string; model?: string | null; signal: AbortSignal; check?: boolean;
}): AsyncGenerator<HarnessEvent> {
  let first = false;
  if (!a.session) {
    const r = await call(a, 'session/new', { cwd: `${LIB_ROOT}/${opts.botId}`, mcpServers: opts.check ? [] : hqTools(opts.botId, def.id) });
    const id = String(r?.sessionId ?? '');
    if (!id) throw new Error(`${def.name} did not start a session`);
    // Ollama is the default wherever the harness can run it. Gemini CLI keeps its own default.
    const listed = choicesOf(r, MODEL_OPTION);
    const ollamaDefault = ollamaKeyFor(accountOf(opts.botId)) ? defaultHarnessModel(def.id) : null;
    const defaultModel = (ollamaDefault && offeredModel(listed, ollamaDefault)) || listed?.option.currentValue || ollamaDefault;
    a.session = { id, conversation: opts.conversation, info: r, defaultModel, applied: { model: null, effort: null } };
    const startModel = usableHarnessModel(opts.botId, opts.model) ?? defaultModel;
    a.session.applied = await setUpSession(a, id, r, { model: startModel, effort: opts.effort });
    first = true;
  } else {
    // The bot's model or effort may have changed since the session started.
    const nextModel = usableHarnessModel(opts.botId, opts.model) ?? a.session.defaultModel;
    a.session.applied = await applySettings(a, a.session.id, a.session.info, { model: nextModel, effort: opts.effort }, a.session.applied);
  }
  // A model the harness did not take must not pass for the one that was picked.
  const wanted = usableHarnessModel(opts.botId, opts.model) ?? a.session.defaultModel;
  if (wanted && a.session.applied.model !== wanted && !(isOllamaModel(wanted) && a.session.applied.model && bareOllamaModel(a.session.applied.model) === bareOllamaModel(wanted))) {
    throw new Error(`${def.name} does not offer the model “${wanted}”. Pick another model in the Engine panel.`);
  }
  const sessionId = a.session.id;
  const text = first && opts.instructions ? `${opts.instructions}\n\n---\n\n${opts.input}` : opts.input;

  // Updates arrive while the prompt call is open; queue them for the generator.
  const queue: HarnessEvent[] = [];
  let wake: (() => void) | null = null;
  let finished = false;
  let failure: Error | null = null;
  // Whether the turn produced anything: a harness that cannot reach its model may end it with nothing.
  let said = false;
  const push = (e: HarnessEvent) => { if (e.type !== 'response.reasoning_text.delta') said = true; queue.push(e); wake?.(); };
  const quiet = new Set<string>();
  // A call is shown once we know what it is (its input, or it has started or ended), merging fields
  // that later updates fill in, so a call to one of the app's tools keeps its name.
  const calls = new Map<string, { u: any; shown: boolean }>();
  const showCall = (id: string) => {
    const c = calls.get(id);
    if (!c || c.shown) return;
    c.shown = true;
    const u = c.u;
    push({ type: 'response.output_item.added', data: { item: { type: 'function_call', call_id: id, name: toolName(u), arguments: JSON.stringify({ title: u.title ?? '', ...(u.rawInput && typeof u.rawInput === 'object' ? u.rawInput : {}) }) } } });
  };
  const known = (u: any) => (u.rawInput && typeof u.rawInput === 'object' && Object.keys(u.rawInput).length > 0) || u.status === 'in_progress' || u.status === 'completed' || u.status === 'failed';
  a.onUpdate = (u: any) => {
    if (!u || typeof u !== 'object') return;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (typeof u.content?.text === 'string') push({ type: 'response.output_text.delta', data: { delta: u.content.text } });
        break;
      case 'agent_thought_chunk':
        if (typeof u.content?.text === 'string') push({ type: 'response.reasoning_text.delta', data: { delta: u.content.text } });
        break;
      case 'tool_call': {
        const id = String(u.toolCallId ?? '');
        if (QUIET_KINDS.has(u.kind)) { quiet.add(id); break; }
        calls.set(id, { u: { ...u }, shown: false });
        if (known(u)) showCall(id);
        break;
      }
      case 'tool_call_update': {
        const id = String(u.toolCallId ?? '');
        if (quiet.has(id)) break;
        const c = calls.get(id);
        if (c) {
          for (const [k, v] of Object.entries(u)) if (v !== undefined && v !== null && k !== 'sessionUpdate') c.u[k] = v;
          if (known(c.u)) showCall(id);
        } else if (QUIET_KINDS.has(u.kind)) { quiet.add(id); break; }
        else { calls.set(id, { u: { ...u }, shown: false }); showCall(id); }
        if (u.status !== 'completed' && u.status !== 'failed') break;
        const out = outputText(u);
        const exit = u.rawOutput?.exit_code;
        const output = u.status === 'failed' ? JSON.stringify({ error: out.trim().slice(0, 300) || 'failed' }) : typeof exit === 'number' ? JSON.stringify({ exit_code: exit, output: out.slice(0, 2000) }) : out.slice(0, 2000);
        push({ type: 'response.output_item.done', data: { item: { type: 'function_call_output', call_id: id, output } } });
        break;
      }
    }
  };

  const stop = () => send(a, { method: 'session/cancel', params: { sessionId } });
  // A Stop pressed while the harness was starting must still keep the prompt from running.
  if (opts.signal.aborted) { a.onUpdate = null; throw new Error('interrupted'); }
  opts.signal.addEventListener('abort', stop, { once: true });
  withTurnSlot(a.harness, opts.signal, () => call(a, 'session/prompt', { sessionId, prompt: [{ type: 'text', text }] }))
    .catch((e) => { failure = e instanceof Error ? e : new Error(String(e)); })
    .finally(() => { finished = true; wake?.(); });

  try {
    for (;;) {
      while (queue.length) yield queue.shift()!;
      if (finished) break;
      await new Promise<void>((r) => { wake = r; });
      wake = null;
    }
    while (queue.length) yield queue.shift()!;
    if (failure && !opts.signal.aborted) throw failure;
    if (!said && !opts.signal.aborted) throw new Error(`${def.name} ended the turn without replying. Its sign-in or model on the computer may need setting up.`);
  } finally {
    opts.signal.removeEventListener('abort', stop);
    if (a.onUpdate) a.onUpdate = null;
  }
}
