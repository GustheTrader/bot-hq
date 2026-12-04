import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Google sign-in for Gemini CLI, from the browser. Gemini CLI's own sign-in for a machine with no browser
 * (NO_BROWSER) prints a Google link, then asks for the code Google shows after sign-in. It only does so in a terminal,
 * so it runs under `script`, which gives it one; the person pastes the code in Settings and it is typed in here.
 * Gemini CLI then saves the sign-in itself (`.gemini/oauth_creds.json` in its home); Bot HQ never reads a token.
 */

/** Gemini CLI's own folder in a home (GEMINI_CLI_HOME, or the user's home). */
export const geminiDir = (home: string) => path.join(home, '.gemini');
export const geminiCredsFile = (home: string) => path.join(geminiDir(home), 'oauth_creds.json');

/**
 * Sets (or with null, clears) how Gemini CLI in `home` signs in, keeping every other setting. Google sign-in may only
 * be selected where a sign-in is saved: with it selected and none there, Gemini CLI starts a sign-in on its own, which
 * in a bot's ACP process would read the app's messages as the code.
 */
export function selectGeminiAuth(home: string, type: 'oauth-personal' | 'gemini-api-key' | null) {
  const file = path.join(geminiDir(home), 'settings.json');
  let s: any = {};
  try { s = JSON.parse(fs.readFileSync(file, 'utf8')) ?? {}; } catch { /* none yet, or unreadable: start from empty */ }
  const now = s?.security?.auth?.selectedType ?? null;
  if (now === type) return;
  s.security = { ...(s.security ?? {}), auth: { ...(s.security?.auth ?? {}) } };
  if (type) s.security.auth.selectedType = type;
  else delete s.security.auth.selectedType;
  fs.mkdirSync(geminiDir(home), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

interface Login { child: ChildProcess; home: string; text: string; url: string | null; timer: NodeJS.Timeout; done: boolean }
const logins = new Map<string, Login>();
const LIFETIME_MS = 10 * 60_000;
const ESC = /\u001b\[[0-9;?<>=]*[A-Za-z]|\u001b[()][A-Z0-9]|\r/g;
const URL_RE = /https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?\S+/;

function stop(key: string) {
  const l = logins.get(key);
  if (!l) return;
  logins.delete(key);
  clearTimeout(l.timer);
  try { if (l.child.pid) process.kill(-l.child.pid, 'SIGTERM'); } catch { try { l.child.kill('SIGTERM'); } catch { /* gone */ } }
}

/** Starts Gemini CLI's Google sign-in for `home` and resolves with the link to open. */
export function startGeminiLogin(key: string, home: string): Promise<string> {
  stop(key);
  fs.mkdirSync(geminiDir(home), { recursive: true, mode: 0o700 });
  selectGeminiAuth(home, 'oauth-personal');
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn('script', ['-qfc', 'gemini', '/dev/null'], {
        cwd: home,
        detached: true, // its own process group, so stopping it also stops Gemini CLI under `script`
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME ?? home, USER: process.env.USER ?? 'root', LANG: process.env.LANG ?? 'C.UTF-8', TERM: 'dumb', NO_COLOR: '1', NO_BROWSER: 'true', GEMINI_CLI_HOME: home },
      });
    } catch (e: any) { reject(new Error(`Could not start the Google sign-in: ${e?.message ?? e}`)); return; }
    const l: Login = { child, home, text: '', url: null, timer: setTimeout(() => stop(key), LIFETIME_MS), done: false };
    logins.set(key, l);
    let settled = false;
    const give = setTimeout(() => { if (!settled) { settled = true; stop(key); reject(new Error('Gemini CLI did not offer a Google sign-in in time. Try again.')); } }, 60_000);
    const onData = (b: Buffer) => {
      l.text = (l.text + b.toString('utf8').replace(ESC, '')).slice(-12_000);
      if (!settled && /Enter the authorization code/.test(l.text)) {
        const url = URL_RE.exec(l.text)?.[0] ?? null;
        if (url) { settled = true; clearTimeout(give); l.url = url; resolve(url); }
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', (e) => {
      if (logins.get(key) === l) stop(key);
      if (!settled) { settled = true; clearTimeout(give); reject(new Error(/ENOENT/.test(String(e)) ? 'Gemini CLI is not installed on the computer.' : `The Google sign-in failed: ${e.message}`)); }
    });
    child.on('close', () => {
      if (logins.get(key) === l) { clearTimeout(l.timer); logins.delete(key); }
      if (!settled) { settled = true; clearTimeout(give); reject(new Error('The Google sign-in stopped before it offered a link.')); }
    });
  });
}

/** Whether a sign-in is waiting for its code. */
export const geminiLoginPending = (key: string) => logins.has(key);

/** Types the code Google showed into Gemini CLI and waits until it has saved the sign-in. */
export async function finishGeminiLogin(key: string, code: string): Promise<void> {
  const l = logins.get(key);
  if (!l) throw new Error('No Google sign-in is waiting. Start again.');
  const clean = code.trim();
  if (!/^[A-Za-z0-9/_.~-]{10,400}$/.test(clean)) throw new Error('That doesn’t look like the code Google shows. Copy it whole.');
  const file = geminiCredsFile(l.home);
  const before = fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0;
  const from = l.text.length;
  l.child.stdin?.write(`${clean}\n`);
  const deadline = Date.now() + 60_000;
  try {
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      if (fs.existsSync(file) && fs.statSync(file).mtimeMs !== before) return;
      const after = l.text.slice(from);
      const failed = /(invalid_grant|Failed to authenticate[^\n]{0,120}|Authentication failed[^\n]{0,120}|Authorization code is required)/i.exec(after);
      if (failed) throw new Error(`Google refused the code: ${failed[0].slice(0, 160)}. Start again and copy the newest code.`);
      if (!logins.has(key)) throw new Error('The Google sign-in stopped before it finished. Start again.');
    }
    throw new Error('Gemini CLI did not finish the sign-in in time. Start again.');
  } finally { stop(key); }
}

export function cancelGeminiLogin(key: string) { stop(key); }
