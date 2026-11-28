import { spawn as nodeSpawn, execFile } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

/**
 * Signing the computer in to GitHub from the app itself (no terminal): runs `gh auth login --web` on the computer,
 * reads the one-time code it prints, and hands that code and github.com/login/device to the page. The person
 * approves on github.com; gh notices, saves its sign-in on the computer and exits; then `gh auth setup-git` lets git
 * use it. The token never leaves the computer and is never read by Bot HQ.
 */

export const DEVICE_URL = 'https://github.com/login/device';
const LIFETIME_MS = 15 * 60_000;

export type DeviceState =
  | { state: 'idle' }
  | { state: 'waiting'; code: string; url: string; startedAt: number }
  | { state: 'done'; account: string | null }
  | { state: 'error'; error: string };

/** The one-time code in gh's output ("First copy your one-time code: ABCD-1234"). */
export function parseDeviceCode(text: string): string | null {
  return /one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/i.exec(text)?.[1]?.toUpperCase() ?? null;
}

export type Spawn = (cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv; stdio: ['pipe', 'pipe', 'pipe'] }) => ChildProcess;

/**
 * One sign-in at a time per key: 'computer' is the computer's own gh sign-in (routes-workspace.ts); 'user:<id>' is a
 * person's own GitHub account for their backups (github-backup.ts), kept in its own GH_CONFIG_DIR.
 */
type Slot = { current: { proc: ChildProcess; state: DeviceState; timer: NodeJS.Timeout } | null; last: DeviceState; starting: Promise<{ code: string; url: string }> | null };
const slots = new Map<string, Slot>();
const slot = (key: string) => slots.get(key) ?? slots.set(key, { current: null, last: { state: 'idle' }, starting: null }).get(key)!;
const COMPUTER = 'computer';

export function deviceStatus(key = COMPUTER): DeviceState {
  const s = slot(key);
  return s.current ? s.current.state : s.last;
}

/** Starts the computer's sign-in (or returns the one already waiting) and resolves with the code to show. */
export function startDeviceLogin(spawn: Spawn = nodeSpawn as unknown as Spawn, setupGit: () => Promise<void> = defaultSetupGit): Promise<{ code: string; url: string }> {
  return startDeviceLoginFor(COMPUTER, {}, spawn, setupGit);
}

/**
 * Starts a sign-in under `key` with extra environment for gh (GH_CONFIG_DIR for a person's own account), and
 * resolves with the code to show. `after` runs once gh has signed in (the computer's sign-in sets up git with it).
 */
export function startDeviceLoginFor(key: string, extraEnv: Record<string, string>, spawn: Spawn = nodeSpawn as unknown as Spawn, after: () => Promise<void> = async () => {}): Promise<{ code: string; url: string }> {
  const s = slot(key);
  if (s.current?.state.state === 'waiting') return Promise.resolve({ code: s.current.state.code, url: s.current.state.url });
  // A second start before gh has printed its code waits for the same one instead of starting another gh.
  if (s.starting) return s.starting;
  const started = new Promise<{ code: string; url: string }>((resolve, reject) => {
    let proc: ChildProcess;
    try {
      // GH_BROWSER/BROWSER = `true`: gh "opens" a browser by running a no-op, since there is none on the computer.
      proc = spawn('gh', ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web'], {
        env: { ...process.env, ...extraEnv, GH_BROWSER: 'true', BROWSER: 'true', GH_PROMPT_DISABLED: '' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e: any) { reject(new Error(`Could not start GitHub sign-in: ${e?.message ?? e}`)); return; }

    let text = '';
    let settled = false;
    // Only the sign-in still in progress reports a result: one that was cancelled (or replaced) exits quietly
    // instead of turning "cancelled" into an error.
    const finish = (st: DeviceState) => {
      if (s.current?.proc !== proc) return;
      clearTimeout(s.current.timer);
      s.current = null;
      s.last = st;
    };
    const timer = setTimeout(() => { try { proc.kill(); } catch { /* gone */ } finish({ state: 'error', error: 'The sign-in code expired. Start again.' }); }, LIFETIME_MS);
    s.current = { proc, state: { state: 'idle' }, timer };

    const onData = (b: Buffer) => {
      text += b.toString();
      const code = !settled ? parseDeviceCode(text) : null;
      if (code && s.current?.proc === proc) {
        settled = true;
        s.current.state = { state: 'waiting', code, url: DEVICE_URL, startedAt: Date.now() };
        try { proc.stdin?.write('\n'); } catch { /* not waiting for Enter */ }
        resolve({ code, url: DEVICE_URL });
      }
    };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.on('error', (e) => {
      const msg = /ENOENT/.test(String(e)) ? 'The GitHub command line (gh) is not installed on the computer.' : `GitHub sign-in failed: ${e.message}`;
      finish({ state: 'error', error: msg });
      if (!settled) { settled = true; reject(new Error(msg)); }
    });
    proc.on('exit', (code) => {
      if (code === 0) {
        const account = /Logged in as ([A-Za-z0-9-]+)/.exec(text)?.[1] ?? null;
        after().catch(() => {}).finally(() => finish({ state: 'done', account }));
      } else {
        const line = text.split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? '';
        finish({ state: 'error', error: line ? `GitHub sign-in did not finish: ${line.slice(0, 160)}` : 'GitHub sign-in did not finish.' });
      }
      if (!settled) { settled = true; reject(new Error(text.trim().split('\n').pop()?.slice(0, 200) || 'GitHub sign-in stopped before it showed a code.')); }
    });
  });
  s.starting = started;
  const clear = () => { if (s.starting === started) s.starting = null; };
  started.then(clear, clear);
  return started;
}

/** Stops a sign-in that is waiting (the person closed it). */
export function cancelDeviceLogin(key = COMPUTER): void {
  const s = slot(key);
  if (!s.current) return;
  try { s.current.proc.kill(); } catch { /* gone */ }
  clearTimeout(s.current.timer);
  s.current = null;
  s.last = { state: 'idle' };
}

function defaultSetupGit(): Promise<void> {
  return new Promise((resolve) => execFile('gh', ['auth', 'setup-git'], { timeout: 15_000 }, () => resolve()));
}
