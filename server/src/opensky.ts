import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Context } from 'hono';
import { displayFor } from './box.js';
import { ownsComputer } from './computer-owner.js';
import { readyScreen } from './computer.js';
import { env } from './env.js';
import { userFromCookieHeader } from './lib/auth.js';
import { savedKeys } from './provider-keys.js';

/**
 * OpenSky (github.com/saadkamal/opensky, MIT): a desktop agent. People install it on their own computer (the OpenSky
 * page links to it); here its command line reads a bot's own screen on this server.
 *
 * Bots may only ask what is on the screen, or scroll it. OpenSky's own rule is that a click or typing needs a person to
 * enter a code in a terminal, and without a terminal it refuses. But its built-in commands ("type …", "press …") skip
 * that, so a bot's words never reach it as they are: openskyRequest() wraps every question.
 *
 * It is outside code, so it runs as a user of its own with an empty home and only the one key it needs.
 */
export const OPENSKY_VERSION = '0.9.22';
const DIR = process.env.OPENSKY_DIR || '/opt/opensky';
/** Reads pictures, open weights. Served by Ollama Cloud, which gets the screenshot. */
const MODEL = process.env.OPENSKY_MODEL || 'gemma4:31b';
const MODEL_URL = (process.env.OLLAMA_CLOUD_URL ?? 'https://ollama.com/v1').replace(/\/+$/, '');
/** Below the sandbox accounts (SANDBOX_UID_BASE), and no account on the computer. */
const UID = 199_001;
const TIMEOUT_MS = 60_000;
const MAX_QUESTION = 1000;

const key = () => savedKeys()['ollama-cloud'] || process.env.OLLAMA_API_KEY || '';
const cli = () => path.join(DIR, 'bin', 'opensky-cli.js');

/** Only root can start it as its own user. Without that it would run with the server's own access, so it does not run. */
const canSeparate = () => process.getuid?.() === 0;

/** Installed (server/scripts/install-opensky.sh), with a key for its model, on a computer whose screens are here. */
export const openskyReady = () => env.localBox && canSeparate() && !!key() && fs.existsSync(cli());

export class OpenskyError extends Error {}

/** What OpenSky is asked. Never a bare command: those can type and press keys without approval. */
export function openskyRequest(a: { question?: unknown; scroll?: unknown }): string {
  if (a.scroll !== undefined && a.scroll !== null && a.scroll !== '') {
    if (a.scroll !== 'up' && a.scroll !== 'down') throw new OpenskyError('scroll must be "up" or "down".');
    return `scroll ${a.scroll}`;
  }
  const question = String(a.question ?? '').replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim();
  if (!question) throw new OpenskyError('Give a question about the screen, or scroll.');
  if (question.length > MAX_QUESTION) throw new OpenskyError(`Keep the question under ${MAX_QUESTION} characters.`);
  return `Look at the screen and answer in words only, without clicking, typing or opening anything. Question: ${question}`;
}

/** The answer in OpenSky's --json output: its last done or error event. */
export function openskyAnswer(stdout: string): { ok: boolean; text: string } {
  let last: { ok: boolean; text: string } | null = null;
  for (const line of stdout.split('\n')) {
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    if (e?.type === 'done') last = { ok: true, text: String(e.text ?? '') };
    else if (e?.type === 'error') last = { ok: false, text: String(e.message ?? '') };
  }
  return last ?? { ok: false, text: 'OpenSky gave no answer.' };
}

/** One OpenSky run on a screen. Exported for the check in scripts; bots go through askOpensky. */
export function runOpensky(request: string, display: string): Promise<string> {
  if (!canSeparate()) throw new OpenskyError('OpenSky needs Bot HQ to run as root, so that it can run as a separate user.');
  // A new private folder each run: no one can prepare it beforehand, and nothing is kept from one run to the next.
  const home = fs.mkdtempSync('/var/tmp/opensky-');
  fs.chownSync(home, UID, UID);
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [cli(), '--json', '--provider', 'custom', '--model', MODEL, request], {
      cwd: home,
      detached: true, // a session of its own, so no terminal: OpenSky then refuses clicks and typing
      stdio: ['ignore', 'pipe', 'ignore'],
      uid: UID,
      gid: UID,
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8', DISPLAY: display, OPENSKY_CUSTOM_BASE_URL: MODEL_URL, OPENSKY_CUSTOM_API_KEY: key() },
    });
    let out = '';
    let late = false;
    const clean = () => fs.rm(home, { recursive: true, force: true }, () => {});
    const stop = () => { try { process.kill(-p.pid!, 'SIGKILL'); } catch { /* already gone */ } };
    const timer = setTimeout(() => { late = true; stop(); }, TIMEOUT_MS);
    p.stdout!.setEncoding('utf8').on('data', (d: string) => { if (out.length < 200_000) out += d; });
    p.on('error', (e) => { clearTimeout(timer); clean(); reject(new OpenskyError(`OpenSky did not start: ${e.message}`)); });
    p.on('close', () => { clearTimeout(timer); stop(); clean(); if (late) reject(new OpenskyError('OpenSky took too long.')); else resolve(out); });
  });
}

/** Ask about (or scroll) this bot's own screen. Only for the computer owner's bots: other accounts' screens are sealed off. */
export async function askOpensky(userId: string, botId: string, a: { question?: unknown; scroll?: unknown }): Promise<string> {
  const request = openskyRequest(a);
  if (!openskyReady()) throw new OpenskyError('OpenSky is not set up on this server.');
  if (!ownsComputer(userId)) throw new OpenskyError('OpenSky is only for the bots of this computer’s owner.');
  const screen = await readyScreen(userId, botId);
  const r = openskyAnswer(await runOpensky(request, displayFor(screen.screenId)));
  if (!r.ok) throw new OpenskyError(r.text);
  return r.text;
}

/** For the OpenSky page: whether this account's bots can use it here. */
export function openskyState(c: Context): Response {
  const user = userFromCookieHeader(c.req.header('cookie'));
  if (!user) return c.json({ error: 'Sign in first' }, 401);
  return c.json({ version: OPENSKY_VERSION, bots: openskyReady() && ownsComputer(user.id) });
}
