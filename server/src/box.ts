import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { agent37, Agent37Error } from './agent37.js';
import { perAccountBoxes } from './boxes.js';
import { env } from './env.js';
import { profile } from './profile.js';
import { orgo } from './orgo.js';

/**
 * The box: the one computer every bot works on. Three providers, one surface.
 *
 *   local    this server runs on the box (HQ_LOCAL=1 or COMPUTER_PROVIDER=local): plain shell and disk.
 *   orgo     an Orgo cloud computer, reached through its API at ORGO_COMPUTER_ID.
 *   agent37  an Agent37 sandbox, reached through its exec API: one per account (boxes.ts). `box` itself is the
 *            computer owner's (AGENT37_COMPUTER_ID); anything done for an account goes through `boxFor(userId)`.
 *
 * Agent37's agent37-base image is headless: it has no X display and no files API, so commands are the
 * whole box and every file read or write goes over exec.
 */

export interface BashResult { output: string; exit_code: number }

/** Orgo screen id -> X display. The default screen is :99, "screen-100" is :100. */
export const displayFor = (screenId?: string | null) => (!screenId || screenId === 'default' ? ':99' : `:${screenId.replace('screen-', '')}`);

/** Only what a desktop command needs; none of this server's secrets. */
function shellEnv(screenId?: string | null): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: process.env.HOME ?? profile.paths.homeFallback,
    USER: process.env.USER ?? 'root',
    LANG: process.env.LANG ?? 'C.UTF-8',
    DISPLAY: displayFor(screenId),
  };
}

function localBash(command: string, timeoutSec: number, screenId?: string | null): Promise<BashResult> {
  return new Promise((resolve) => {
    execFile('bash', ['-c', command], { timeout: timeoutSec * 1000, maxBuffer: 32 * 1024 * 1024, env: shellEnv(screenId) }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0;
      resolve({ output: `${stdout ?? ''}${stderr ?? ''}`, exit_code: code });
    });
  });
}

/** A path safe to put inside single quotes in a shell command. */
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The box surface, for one Agent37 box (`id()` says which) or the shared Orgo/local computer. */
function makeBox(id: () => Promise<string> | string) {
  const remote37 = () => env.computerProvider === 'agent37' && !env.localBox;

  /** One command; `pinned` keeps every step of a multi-step operation on the same Agent37 box. */
  async function run(pinned: string | null, command: string, timeoutSec = 60, screenId?: string | null): Promise<BashResult> {
    if (env.localBox) return localBash(command, timeoutSec, screenId);
    if (env.computerProvider === 'agent37') {
      // A headless box: DISPLAY is only exported if a caller names a screen, which agent37 has none of.
      const r = await agent37.exec(pinned ?? (await id()), command, { timeoutSec });
      return { output: r.output, exit_code: r.exit_code };
    }
    if (!env.orgoComputerId) throw new Error('ORGO_COMPUTER_ID is not set');
    const cmd = `export DISPLAY=${displayFor(screenId)}; ${command}`;
    const r = await orgo.bash(env.orgoComputerId, screenId ?? undefined, cmd, timeoutSec);
    return { output: r.output ?? '', exit_code: r.exit_code ?? (r.success ? 0 : 1) };
  }

  const self = {
  local: env.localBox,

  /** Run a bash command on the box. `screenId` picks which screen's DISPLAY it sees. */
  bash(command: string, timeoutSec = 60, screenId?: string | null): Promise<BashResult> {
    return run(null, command, timeoutSec, screenId);
  },

  async writeFile(file: string, content: string | Buffer, mode = '0644'): Promise<void> {
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    // Resolved once: a reassignment halfway through must not split one file across two boxes.
    const pinned = remote37() ? await id() : null;
    if (env.localBox) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      // Created with its mode (and 0600 while a stricter one is pending), so it is never readable by others mid-write.
      await fs.writeFile(file, buf, { mode: parseInt(mode, 8) & 0o600 });
      await fs.chmod(file, parseInt(mode, 8));
      return;
    }
    if (env.computerProvider === 'agent37' && agent37.hasFilesApi()) {
      await agent37.putFileContent(pinned!, file, buf);
      const m = await run(pinned, `chmod ${mode} ${q(file)}`, 30);
      if (m.exit_code !== 0) throw new Error(`could not set the mode of ${file}: ${m.output.slice(0, 200)}`);
      return;
    }
    // Orgo drops very long commands, so the file goes over in base64 pieces.
    const b64 = buf.toString('base64');
    const tmp = `${file}.b64`;
    const first = await run(pinned, `mkdir -p ${q(path.dirname(file))} && (umask 077; : > ${q(tmp)}) && echo ok`, 30);
    if (!first.output.includes('ok')) throw new Error(`could not write ${file}: ${first.output.slice(0, 200)}`);
    for (let i = 0; i < b64.length; i += 60000) await run(pinned, `printf '%s' '${b64.slice(i, i + 60000)}' >> ${q(tmp)}`, 30);
    const done = await run(pinned, `(umask 077; base64 -d ${q(tmp)} > ${q(file)}) && rm -f ${q(tmp)} && chmod ${mode} ${q(file)} && echo ok`, 30);
    if (!done.output.includes('ok')) throw new Error(`could not write ${file}: ${done.output.slice(0, 200)}`);
  },

  /**
   * Read a file from the box, or null if it isn't there. Meant for small files.
   * agent37 caps exec output at 512 KB, so a base64 read tops out near 380 KB; on an agent template set
   * AGENT37_FILES_API=1 to stream the file instead and lift that.
   */
  async readFile(file: string): Promise<Buffer | null> {
    if (env.localBox) {
      try { return await fs.readFile(file); } catch { return null; }
    }
    if (env.computerProvider === 'agent37') {
      const box37 = await id();
      if (agent37.hasFilesApi()) {
        try { return Buffer.from(await agent37.fileContent(box37, file)); }
        // Only "not there" is a missing file: an outage, a bad key or a timeout must not read as one.
        catch (e) { if (e instanceof Agent37Error && e.status === 404) return null; throw e; }
      }
      // Over exec the output is capped: a cut-off base64 would decode to a short file with no error, so refuse it.
      // Missing is its own answer; an empty file is empty output; a failed read (e.g. permission denied) is an error.
      const r = await agent37.exec(box37, `if [ -f ${q(file)} ]; then base64 -w0 ${q(file)}; else echo __missing__; fi`, { timeoutSec: 60 });
      if (r.truncated) throw new Error(`${file} is too large to read over exec; on an agent template set AGENT37_FILES_API=1`);
      const out = r.output.trim();
      if (r.exit_code === 0 && out === '__missing__') return null;
      if (r.exit_code !== 0) throw new Error(`could not read ${file}: ${out.slice(0, 200)}`);
      return Buffer.from(out, 'base64');
    }
    const r = await self.bash(`[ -f ${q(file)} ] && base64 -w0 ${q(file)} || echo __missing__`, 60);
    const out = r.output.trim();
    if (!out || out.endsWith('__missing__')) return null;
    return Buffer.from(out, 'base64');
  },

  quote: q,
  };
  return self;
}

export type Box = ReturnType<typeof makeBox>;

/** The computer owner's box: the shared Orgo/local computer, or AGENT37_COMPUTER_ID. */
export const box: Box = makeBox(() => {
  if (!env.agent37ComputerId) throw new Error('AGENT37_COMPUTER_ID is not set');
  return env.agent37ComputerId;
});

const perAccount = new Map<string, Box>();

/**
 * The box an account's bots work on. On Agent37 that is the account's own sandbox (created on first use when
 * AGENT37_PROVISION=1); with Orgo or the local computer every account shares the one machine, so it is `box`.
 */
export function boxFor(userId: string): Box {
  if (!perAccountBoxes()) return box;
  let b = perAccount.get(userId);
  // Through ensureComputer: the box is created if it may be, started if it was stopped, and checked at most every
  // 30 s, so a command never meets a stopped or booting box. (Imported late: computer.ts imports this module.)
  if (!b) { b = makeBox(async () => (await import('./computer.js')).ensureComputer(userId)); perAccount.set(userId, b); }
  return b;
}
