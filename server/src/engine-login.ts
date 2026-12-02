import { spawn, type ChildProcess } from 'node:child_process';
import { profile } from './profile.js';

/**
 * Claude subscription sign-in without the bot's screen. Claude Code's own command prints an
 * authorization link and then waits for the code that page shows; we run it with pipes, hand the
 * link to the web app, and feed the code back in. Nothing here sees a token: Claude Code exchanges
 * the code and keeps the credential in ~/.claude. Hermes adopts that same login
 * (`auth.adopt_external_logins`), so one sign-in covers both the Claude Code harness and Hermes'
 * Claude provider.
 */

interface Pending { child: ChildProcess; out: () => string; done: Promise<number | null>; timer: NodeJS.Timeout }

/** One sign-in per bot. An entry is here from the moment its command starts until it is finished or cancelled. */
const pending = new Map<string, Pending>();
const LINK = /https:\/\/claude\.(?:ai|com)\/(?:oauth|cai\/oauth)\/authorize\?[^\s]+/;
const WAIT_FOR_CODE_MS = 10 * 60_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The last thing Claude Code said (its reason, when it gives up), without its prompt or the link. */
const tail = (text: string) => (text.replace(LINK, '').split(/\r?\n/).map((l) => l.replace(/^\s*(?:Authorization code:|Paste code here if prompted\s*>)\s*/, '').trim()).filter(Boolean).pop() ?? '').slice(-300);

const stop = (p: Pending) => {
  clearTimeout(p.timer);
  try { p.child.kill('SIGTERM'); } catch { /* already gone */ }
};

/** Whether a sign-in under this key is still waiting for its code (it ends on finish, cancel or the 10-minute timeout). */
export const claudeLoginPending = (botId: string) => pending.has(botId);

/** Stop this bot's sign-in, if one is under way. Also called when the bot is deleted. */
export function cancelClaudeLogin(botId: string): void {
  const p = pending.get(botId);
  if (!p) return;
  pending.delete(botId);
  stop(p);
}

/**
 * Start Claude Code's own sign-in, which Hermes adopts. Returns the link to open. `configDir` signs in to a folder of
 * its own (CLAUDE_CONFIG_DIR: one account's Claude, user-models.ts) instead of the computer's ~/.claude; `botId` is
 * then any key that names the sign-in.
 */
export async function startClaudeLogin(botId: string, home: string, configDir?: string): Promise<string> {
  cancelClaudeLogin(botId);
  let text = '';
  const child = spawn('claude', ['auth', 'login', '--claudeai'], {
    cwd: home,
    stdio: ['pipe', 'pipe', 'pipe'],
    // The person opens the link themselves; a no-op BROWSER keeps the CLI from taking over the
    // computer's screen (Claude Code has no --no-browser flag for `auth login`).
    env: {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: process.env.HOME ?? profile.paths.homeFallback,
      USER: process.env.USER ?? 'root',
      LANG: process.env.LANG ?? 'C.UTF-8',
      BROWSER: '/bin/true',
      ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}),
    },
  });
  child.stdout?.on('data', (d: Buffer) => { text = (text + d.toString('utf8')).slice(-8000); });
  child.stderr?.on('data', (d: Buffer) => { text = (text + d.toString('utf8')).slice(-8000); });
  const done = new Promise<number | null>((resolve) => {
    child.on('close', (code) => resolve(code));
    child.on('error', () => resolve(-1));
  });
  // Registered before the first wait, so a second start (or a cancel) that arrives meanwhile finds
  // this command and stops it; nothing is ever running that `pending` cannot reach.
  const mine: Pending = { child, out: () => text, done, timer: setTimeout(() => cancelClaudeLogin(botId), WAIT_FOR_CODE_MS) };
  pending.set(botId, mine);
  const current = () => pending.get(botId) === mine;
  let exited = false;
  let gaveUp = false; // Claude Code ended by itself, as opposed to being stopped for a newer sign-in or a cancel
  void done.then(() => { exited = true; if (current()) { gaveUp = true; pending.delete(botId); clearTimeout(mine.timer); } });

  for (let i = 0; i < 100 && !exited && current() && !LINK.test(text); i++) await sleep(200);
  if (!current() && !gaveUp) throw new Error('A newer sign-in replaced this one.');
  const link = text.match(LINK)?.[0];
  if (!link || exited) {
    if (current()) cancelClaudeLogin(botId);
    throw new Error(tail(text) || 'Claude Code did not offer a sign-in link.');
  }
  return link;
}

/** Give Claude Code the code from Claude's page and wait for it to finish the sign-in. */
export async function finishClaudeLogin(botId: string, code: string): Promise<void> {
  const p = pending.get(botId);
  if (!p) throw new Error('That sign-in has expired. Start it again.');
  const clean = code.trim();
  if (!clean || clean.length > 2000 || /\s/.test(clean)) throw new Error('That does not look like the code from Claude.');
  pending.delete(botId);
  clearTimeout(p.timer);
  p.child.stdin?.end(`${clean}\n`);
  let giveUp: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => { giveUp = setTimeout(() => resolve('timeout'), 45_000); });
  const exit = await Promise.race([p.done, timeout]);
  clearTimeout(giveUp);
  if (exit === 'timeout') {
    try { p.child.kill('SIGTERM'); } catch { /* already gone */ }
    throw new Error('Claude Code did not finish the sign-in in time.');
  }
  if (exit !== 0) throw new Error(tail(p.out()) || 'Claude did not accept the code.');
}
