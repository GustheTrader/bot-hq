import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { env } from './env.js';
import { accountDir } from './account-github.js';
import { ownsComputer } from './computer-owner.js';
import { cancelClaudeLogin, claudeLoginPending, finishClaudeLogin, startClaudeLogin } from './engine-login.js';
import { claims, planName } from './plan-names.js';
import { cancelGeminiLogin, finishGeminiLogin, geminiCredsFile, geminiDir, geminiLoginPending, startGeminiLogin } from './gemini-login.js';

/**
 * Model subscriptions signed in from the browser (Settings → Subscriptions): Claude, ChatGPT (Codex) and Grok.
 *
 *   An account that does not own the computer: its own sign-ins, in its folder beside its GitHub sign-in. Its bots
 *   link to them (harness.ts for Claude Code and Codex, engine.ts for Hermes), so a sign-in or sign-out reaches every
 *   bot at once.
 *   The computer's owner: the computer's own sign-ins (~/.claude, ~/.codex, the main Hermes home). Everything on the
 *   computer already reads those: the Code tools (T3 Code, OpenCode, herdr, Cloudroom), the owner's Claude Code and
 *   Codex bots, and Hermes. So one sign-in here carries over to all of them.
 *
 * Every sign-in is the provider's own: Claude Code's link and code, Codex's and Hermes' device codes. Bot HQ hands
 * the person the link and code and never reads a token; only plan names leave this module.
 */

export type ModelProvider = 'claude' | 'codex' | 'grok' | 'gemini';
export const MODEL_PROVIDERS: ModelProvider[] = ['claude', 'codex', 'grok', 'gemini'];
export const isModelProvider = (v: unknown): v is ModelProvider => MODEL_PROVIDERS.includes(v as ModelProvider);

/** Beside the account's GitHub sign-in; disconnecting GitHub removes only its own folders (github-backup.ts). */
const root = (userId: string) => path.join(accountDir(userId), 'models');
/** The computer's own Claude Code folder, as every Claude Code on it finds it. */
const computerClaudeDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
/** Claude Code's folder (CLAUDE_CONFIG_DIR): the computer's for its owner, else the account's own. */
export const claudeDir = (userId: string) => (ownsComputer(userId) ? computerClaudeDir() : path.join(root(userId), 'claude'));
/** Codex's folder (CODEX_HOME): the computer's for its owner, else the account's own. */
export const codexDir = (userId: string) => (ownsComputer(userId) ? process.env.CODEX_HOME || path.join(os.homedir(), '.codex') : path.join(root(userId), 'codex'));
/** The Hermes home holding the Grok sign-in: the main one for the owner, else one holding only this account's. */
export const grokHome = (userId: string) => (ownsComputer(userId) ? env.hermesHome : path.join(root(userId), 'hermes'));
/** Gemini CLI's home (GEMINI_CLI_HOME; its files are in .gemini there): the computer's for its owner, else the account's own. */
export const geminiHome = (userId: string) => (ownsComputer(userId) ? process.env.GEMINI_CLI_HOME || os.homedir() : path.join(root(userId), 'gemini'));

const readJson = (file: string): any => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

/** The sign-in file each provider writes, which bots link to. */
export const signInFile = (userId: string, p: ModelProvider) =>
  p === 'claude' ? path.join(claudeDir(userId), '.credentials.json') : p === 'codex' ? path.join(codexDir(userId), 'auth.json')
    : p === 'gemini' ? geminiCredsFile(geminiHome(userId)) : path.join(grokHome(userId), 'auth.json');

/** Whether this account is signed in to `p` (a usable sign-in file is there). */
export function signedIn(userId: string, p: ModelProvider): boolean {
  const f = readJson(signInFile(userId, p));
  if (!f) return false;
  if (p === 'claude') return !!f.claudeAiOauth?.accessToken;
  if (p === 'codex') return !!f.tokens?.access_token;
  if (p === 'gemini') return !!(f.refresh_token || f.access_token);
  return grokUsable(f);
}

/**
 * Hermes keeps a sign-in xAI has refused in the file for a day, marked "dead" (or with its tokens taken out), so its
 * being there is not enough: it would leave the page with a bot that cannot answer and no way to sign in again.
 */
function grokUsable(f: any): boolean {
  const t = f.providers?.['xai-oauth']?.tokens;
  if (t?.access_token || t?.refresh_token) return true;
  const pool = f.credential_pool?.['xai-oauth'];
  return Array.isArray(pool) && pool.some((e: any) => e && e.last_status !== 'dead');
}

/** The plan name, read from the sign-in file (never a token). */
function plan(userId: string, p: ModelProvider): string | null {
  if (p === 'claude') return planName(readJson(signInFile(userId, p))?.claudeAiOauth?.subscriptionType);
  if (p === 'codex') return planName(claims(readJson(signInFile(userId, p))?.tokens?.id_token)?.['https://api.openai.com/auth']?.chatgpt_plan_type);
  return null;
}

// ---------- when an account's sign-ins change ----------

const listeners: ((userId: string, p: ModelProvider) => void)[] = [];
/** Called after a sign-in finishes or a sign-out: engine.ts restarts the account's Hermes engines so they link it. */
export function onSignInChange(fn: (userId: string, p: ModelProvider) => void) { listeners.push(fn); }
const changed = (userId: string, p: ModelProvider) => { for (const fn of listeners) { try { fn(userId, p); } catch { /* one listener's failure is its own */ } } };

// ---------- sign-ins in progress ----------

export type Pending =
  | { state: 'waiting'; url: string; code: string | null; needsCode: boolean; startedAt: number }
  | { state: 'error'; error: string };

interface Device { child: ChildProcess; state: Pending; timer: NodeJS.Timeout }
const devices = new Map<string, Device>();
/** Sign-ins that end with a code pasted back (Claude, Google), by `user:provider`. */
const codeWaiting = new Map<string, Pending>();
const key = (userId: string, p: ModelProvider) => `${userId}:${p}`;
const LIFETIME_MS = 15 * 60_000;
const ANSI = /\u001b\[[0-9;]*m/g;

const NAMES: Record<ModelProvider, string> = { claude: 'Claude', codex: 'ChatGPT', grok: 'Grok', gemini: 'Google Gemini' };

/** The device-code sign-ins: the command, its environment, how to read the link and code, how long it may take to show them. */
function deviceCommand(userId: string, p: 'codex' | 'grok') {
  const base = { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME ?? '/root', USER: process.env.USER ?? 'root', LANG: process.env.LANG ?? 'C.UTF-8', BROWSER: '/bin/true', NO_COLOR: '1' };
  if (p === 'codex') {
    return {
      cmd: 'codex', args: ['login', '--device-auth'], env: { ...base, CODEX_HOME: codexDir(userId) }, dir: codexDir(userId), waitMs: 45_000,
      read: (text: string) => ({ url: /https:\/\/auth\.openai\.com\/codex\/device\S*/.exec(text)?.[0] ?? null, code: /\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/.exec(text)?.[0] ?? null }),
    };
  }
  // A Hermes home of its own prepares its runtime on first use (about a minute), so the link takes longer the first time.
  return {
    cmd: env.hermesBin, args: ['auth', 'add', 'xai-oauth', '--no-browser'], env: { ...base, HERMES_HOME: grokHome(userId) }, dir: grokHome(userId), waitMs: 180_000,
    read: (text: string) => ({ url: /Open:\s*(https:\/\/\S+)/.exec(text)?.[1] ?? null, code: /enter code:\s*(\S+)/i.exec(text)?.[1] ?? null }),
  };
}

function startDevice(userId: string, p: 'codex' | 'grok'): Promise<Pending> {
  const k = key(userId, p);
  const cur = devices.get(k);
  if (cur?.state.state === 'waiting') return Promise.resolve(cur.state);
  stopDevice(k);
  const c = deviceCommand(userId, p);
  fs.mkdirSync(c.dir, { recursive: true, mode: 0o700 });
  return new Promise((resolve, reject) => {
    let text = '';
    let settled = false;
    let child: ChildProcess;
    try { child = spawn(c.cmd, c.args, { env: c.env, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e: any) { reject(new Error(`Could not start the ${NAMES[p]} sign-in: ${e?.message ?? e}`)); return; }
    const d: Device = { child, state: { state: 'error', error: 'Starting…' }, timer: setTimeout(() => { stopDevice(k); }, LIFETIME_MS) };
    devices.set(k, d);
    const give = setTimeout(() => {
      if (settled) return;
      settled = true;
      stopDevice(k);
      reject(new Error(`${NAMES[p]} did not offer a sign-in code in time. Try again.`));
    }, c.waitMs);
    const onData = (b: Buffer) => {
      text = (text + b.toString('utf8').replace(ANSI, '')).slice(-8000);
      const { url, code } = c.read(text);
      if (!settled && url && code) {
        settled = true;
        clearTimeout(give);
        d.state = { state: 'waiting', url, code, needsCode: false, startedAt: Date.now() };
        resolve(d.state);
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', (e) => {
      const msg = /ENOENT/.test(String(e)) ? `The ${NAMES[p]} sign-in program is not installed on the computer.` : `The ${NAMES[p]} sign-in failed: ${e.message}`;
      if (devices.get(k) === d) { clearTimeout(d.timer); devices.delete(k); }
      if (!settled) { settled = true; clearTimeout(give); reject(new Error(msg)); }
    });
    child.on('close', (code) => {
      if (devices.get(k) !== d) return; // cancelled or replaced
      clearTimeout(d.timer);
      if (code === 0) { devices.delete(k); changed(userId, p); } // signed in: the status reads the file
      else {
        const last = text.split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? '';
        d.state = { state: 'error', error: `${NAMES[p]} sign-in did not finish${last ? `: ${last.slice(0, 160)}` : '.'}` };
      }
      if (!settled) { settled = true; clearTimeout(give); reject(new Error(d.state.state === 'error' ? d.state.error : `${NAMES[p]} sign-in stopped.`)); }
    });
  });
}

function stopDevice(k: string) {
  const d = devices.get(k);
  if (!d) return;
  devices.delete(k);
  clearTimeout(d.timer);
  try { d.child.kill('SIGTERM'); } catch { /* gone */ }
}

/** Starts a sign-in and returns what to show: the link, and the code to type there (Claude gives its code after). */
export async function startSignIn(userId: string, p: ModelProvider): Promise<Pending> {
  if (p === 'codex' || p === 'grok') return startDevice(userId, p);
  let url: string;
  if (p === 'gemini') {
    // Gemini CLI's own Google sign-in, in the folder every Gemini CLI on the computer reads (or the account's own).
    fs.mkdirSync(geminiDir(geminiHome(userId)), { recursive: true, mode: 0o700 });
    url = await startGeminiLogin(`user:${userId}`, geminiHome(userId));
  } else {
    fs.mkdirSync(claudeDir(userId), { recursive: true, mode: 0o700 });
    // The computer's sign-in goes where every Claude Code on it looks: no CLAUDE_CONFIG_DIR unless the computer sets one.
    url = ownsComputer(userId)
      ? await startClaudeLogin(`user:${userId}`, os.homedir(), process.env.CLAUDE_CONFIG_DIR || undefined)
      : await startClaudeLogin(`user:${userId}`, claudeDir(userId), claudeDir(userId));
  }
  const state: Pending = { state: 'waiting', url, code: null, needsCode: true, startedAt: Date.now() };
  codeWaiting.set(key(userId, p), state);
  return state;
}

/** Claude's and Google's pages show a code after sign-in; this hands it to Claude Code or Gemini CLI, which finish. */
export async function finishWithCode(userId: string, p: 'claude' | 'gemini', code: string): Promise<void> {
  try {
    if (p === 'gemini') await finishGeminiLogin(`user:${userId}`, code);
    else await finishClaudeLogin(`user:${userId}`, code);
    changed(userId, p);
  } finally { codeWaiting.delete(key(userId, p)); }
}
export const finishClaude = (userId: string, code: string) => finishWithCode(userId, 'claude', code);

export function cancelSignIn(userId: string, p: ModelProvider) {
  if (p === 'claude') { cancelClaudeLogin(`user:${userId}`); codeWaiting.delete(key(userId, p)); return; }
  if (p === 'gemini') { cancelGeminiLogin(`user:${userId}`); codeWaiting.delete(key(userId, p)); return; }
  stopDevice(key(userId, p));
}

/**
 * Signs out of `p`, taking only that sign-in away. The Grok sign-in shares Hermes' auth.json with every other
 * provider Hermes knows, so only its xAI entries go; on the computer, Claude Code's own settings (.claude.json) stay.
 */
export function signOut(userId: string, p: ModelProvider) {
  cancelSignIn(userId, p);
  if (p === 'grok') removeGrok(signInFile(userId, p));
  else {
    const files = [signInFile(userId, p)];
    if (p === 'claude' && !ownsComputer(userId)) files.push(path.join(claudeDir(userId), '.claude.json'));
    // Gemini CLI also notes which Google account is signed in; the computer's other Gemini settings stay.
    if (p === 'gemini') files.push(path.join(geminiDir(geminiHome(userId)), 'google_accounts.json'));
    for (const f of files) fs.rmSync(f, { force: true });
  }
  changed(userId, p);
}

/** A Hermes auth.json without its xAI sign-in, everything else kept. */
export function withoutGrok(f: any): any {
  if (f?.providers) delete f.providers['xai-oauth'];
  if (f?.credential_pool) delete f.credential_pool['xai-oauth'];
  return f;
}

/** Drops the xAI sign-in from a Hermes auth.json (written whole, then renamed in). */
function removeGrok(file: string) {
  const f = readJson(file);
  if (!f) return;
  withoutGrok(f);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(f, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export interface ModelSignIn { provider: ModelProvider; name: string; signedIn: boolean; plan: string | null; pending: Pending | null }

export function status(userId: string): ModelSignIn[] {
  return MODEL_PROVIDERS.map((p) => {
    const on = signedIn(userId, p);
    // Claude Code's own sign-in ends after 10 minutes unanswered: then it is no longer waiting, and Sign in shows again.
    if (p === 'claude' && codeWaiting.has(key(userId, p)) && !claudeLoginPending(`user:${userId}`)) codeWaiting.delete(key(userId, p));
    if (p === 'gemini' && codeWaiting.has(key(userId, p)) && !geminiLoginPending(`user:${userId}`)) codeWaiting.delete(key(userId, p));
    const pending = on ? null : p === 'claude' || p === 'gemini' ? codeWaiting.get(key(userId, p)) ?? null : devices.get(key(userId, p))?.state ?? null;
    return { provider: p, name: NAMES[p], signedIn: on, plan: on ? plan(userId, p) : null, pending: pending && !(pending.state === 'error' && pending.error === 'Starting…') ? pending : null };
  });
}

// ---------- the account's bots ----------

/**
 * Links a harness bot's config folders to this account's Claude and ChatGPT sign-ins (whatever is there now), after
 * harness.ts has dropped every link to the owner's. A sign-out leaves the link dangling, which reads as signed out.
 */
/** The account's folders its bots' sign-in links lead to (writable in their jails: a sign-in can be refreshed). */
export function accountSignInDirs(userId: string): string[] {
  return [...new Set([
    path.dirname(signInFile(userId, 'claude')), claudeDir(userId), path.dirname(signInFile(userId, 'codex')), codexDir(userId),
    path.dirname(signInFile(userId, 'gemini')), geminiDir(geminiHome(userId)), path.dirname(signInFile(userId, 'grok')),
  ])];
}

export function linkHarnessSignIns(dirs: Record<string, string>, userId: string) {
  const links: [string, string][] = [
    [path.join(dirs.CLAUDE_CONFIG_DIR, '.credentials.json'), signInFile(userId, 'claude')],
    [path.join(dirs.CLAUDE_CONFIG_DIR, '.claude.json'), path.join(claudeDir(userId), '.claude.json')],
    [path.join(dirs.CODEX_HOME, 'auth.json'), signInFile(userId, 'codex')],
    ...(dirs.GEMINI_CLI_HOME ? [
      [geminiCredsFile(dirs.GEMINI_CLI_HOME), signInFile(userId, 'gemini')],
      [path.join(geminiDir(dirs.GEMINI_CLI_HOME), 'google_accounts.json'), path.join(geminiDir(geminiHome(userId)), 'google_accounts.json')],
    ] as [string, string][] : []),
  ];
  for (const [to, from] of links) {
    if (!fs.existsSync(from)) continue;
    try { if (fs.lstatSync(to).isSymbolicLink()) fs.unlinkSync(to); else continue; } catch { /* not there */ }
    fs.symlinkSync(from, to);
  }
}

/**
 * Makes a Hermes engine's auth.json the account's Grok sign-in itself. A link, not a copy: xAI's refresh tokens work
 * once, so of two copies the first to refresh would sign the other out. Hermes locks the file a link leads to.
 */
export function linkGrokSignIn(engineHome: string, userId: string) {
  const grok = signInFile(userId, 'grok');
  if (!fs.existsSync(grok)) return;
  const auth = path.join(engineHome, 'auth.json');
  let link = false;
  try { link = fs.lstatSync(auth).isSymbolicLink(); } catch { /* not there */ }
  if (link) fs.unlinkSync(auth);
  else if (fs.existsSync(auth)) fs.renameSync(auth, `${auth}.before-grok`);
  try { fs.symlinkSync(grok, auth); }
  catch (e: any) {
    // Windows allows links only in Developer Mode: a copy works there until one side refreshes.
    if (process.platform !== 'win32' || e?.code !== 'EPERM') throw e;
    console.warn('[engine] this Windows account may not make links, so Grok Central got a copy of the Grok sign-in. Turn on Developer Mode, or it may need signing in again.');
    fs.copyFileSync(grok, auth);
  }
}

/** Whether the engine's auth.json is that link (or there is no sign-in to link; Windows may only have the copy). */
export function grokLinked(engineHome: string, userId: string): boolean {
  const grok = signInFile(userId, 'grok');
  if (process.platform === 'win32' || !fs.existsSync(grok)) return true;
  try { return fs.readlinkSync(path.join(engineHome, 'auth.json')) === grok; } catch { return false; }
}

/**
 * A Hermes engine of this account: its auth.json is the account's Grok sign-in, and its HOME's ~/.claude and ~/.codex
 * are the account's Claude and ChatGPT sign-ins (Hermes adopts those). Nothing happens for a provider not signed in.
 */
export function linkEngineSignIns(engineHome: string, ownHome: string, userId: string) {
  linkGrokSignIn(engineHome, userId);
  for (const [name, dir] of [['.claude', claudeDir(userId)], ['.codex', codexDir(userId)]] as const) {
    if (!fs.existsSync(dir)) continue;
    const to = path.join(ownHome, name);
    try { if (fs.lstatSync(to).isSymbolicLink()) fs.unlinkSync(to); else continue; } catch { /* not there */ }
    fs.symlinkSync(dir, to);
  }
}
