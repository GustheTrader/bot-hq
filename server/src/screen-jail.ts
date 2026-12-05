import fs from 'node:fs';
import path from 'node:path';
import { displayFor } from './box.js';
import { ownsComputer } from './computer-owner.js';
import { cdpPortFor } from './desk.js';
import { botJailPaths, jailCommon } from './engine.js';
import { env } from './env.js';
import {
  JAIL_PROXY_PORT, JAIL_SCRIPT, botHqPaths, botNet, chownTree, displayJailSpec, engineJailSpec, sandboxState, sandboxUid, xSocketDir,
  type JailSpec,
} from './sandbox.js';

/**
 * The screens of accounts that do not own the computer run sandboxed, like their engines (sandbox.ts):
 *  - the X server and window manager run as the account's uid, in a jail with no network and none of the computer's
 *    files; the X socket sits in a folder of its own (xSocketDir) that only that account's jails see;
 *  - everything the desk scripts start on the screen (its Chrome, terminals, apps) runs in the bot's jail, which they
 *    read from <desk>/screens/<n>/jail.json. Chrome's DevTools port is served to this computer from inside that jail,
 *    and only the bot's own engine jail is given a way to it.
 * The owner's screens are not touched.
 */

/** The home page server the screen's Chrome opens (hqlib.HOME_PORT). */
const HOME_PORT = 7391;

const python = () => process.env.SANDBOX_PYTHON || 'python3';

/** Whether this account's screens and engines run sandboxed. */
export function accountSandboxed(userId: string): boolean {
  return sandboxState() === 'on' && !ownsComputer(userId);
}

/** How local.ts starts an outside account's display: as whom, with which socket folder, and the jail's command. */
export interface DisplayJail {
  /** Written beside the display's pid files: a display started for someone else is restarted. */
  owner: string;
  uid: number;
  xDir: string;
  /** The command words that run a program in the display's jail (prepended to Xvfb's and the window manager's). */
  argv: string[];
}

const displayNum = (screenId: string) => Number(displayFor(screenId).slice(1));

export function displayJail(userId: string, display: number): DisplayJail | null {
  if (!accountSandboxed(userId)) return null;
  const spec = displayJailSpec(userId, display, jailCommon().extraRo);
  return { owner: String(spec.uid), uid: spec.uid, xDir: xSocketDir(display), argv: [python(), '-I', JAIL_SCRIPT, JSON.stringify(spec), '--'] };
}

/** What hqlib.spawn reads: the jail every program it starts on this screen runs in. */
export interface ScreenJailFile {
  python: string;
  script: string;
  spec: JailSpec;
  /** Its Chrome's DevTools port, served from inside Chrome's jail to this computer. */
  cdpPort: number;
  /** Extra Chrome flags: its proxy. */
  chromeArgs: string[];
  /** Folders Bot HQ's desk scripts write as root before a start (Chrome's profile), handed back to the uid after. */
  chown: string[];
}

/** The bot's screen jail, or null when the bot's account owns the computer (or no sandbox is available). */
export async function screenJail(botId: string, screenId: string): Promise<ScreenJailFile | null> {
  const p = botJailPaths(botId);
  if (!p || !accountSandboxed(p.userId)) return null;
  const uid = sandboxUid(p.userId);
  const profileDir = `${env.onBox.profiles}/${botId}`;
  for (const d of [p.libDir, profileDir]) {
    fs.mkdirSync(d, { recursive: true });
    await chownTree(d, uid, uid);
  }
  const common = jailCommon();
  const home = p.home && fs.existsSync(p.home) ? p.home : p.libDir;
  const accountPaths = [...p.accountPaths, profileDir].filter((d) => fs.existsSync(d));
  const chrome = chromeDirs();
  const spec = engineJailSpec({
    userId: p.userId,
    home,
    cwd: p.libDir,
    accountPaths,
    programs: common.programs,
    pathEnv: common.pathEnv,
    privateRoots: common.privateRoots,
    display: true,
    xDir: xSocketDir(displayNum(screenId)),
    copies: common.copies,
    extraRo: [...chrome, '/var/cache/fontconfig', ...common.extraRo],
    extraHide: common.extraHide,
    // Its own network: the screen's home page, its own paths of Bot HQ, the internet through the proxy. No `in` here:
    // hqlib adds Chrome's DevTools port for Chrome's jail alone.
    net: botNet({ hqUrl: env.mcpBaseUrl, hqPaths: botHqPaths(botId), local: [HOME_PORT], blocked: common.blocked }),
  });
  return {
    python: python(),
    script: JAIL_SCRIPT,
    spec,
    cdpPort: cdpPortFor(screenId),
    chromeArgs: [`--proxy-server=http://127.0.0.1:${JAIL_PROXY_PORT}`],
    chown: [profileDir],
  };
}

/** Folders a browser installed outside /usr lives in (Google's Chrome in /opt/google/chrome). */
function chromeDirs(): string[] {
  const out: string[] = [];
  for (const bin of ['/opt/google/chrome/chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/snap/bin/chromium']) {
    try {
      const real = fs.realpathSync(bin);
      if (!real.startsWith('/usr/')) out.push(path.dirname(real));
    } catch { /* not installed */ }
  }
  return [...new Set(out)];
}

const jailFile = (screenId: string) => `${env.onBox.desk}/screens/${displayNum(screenId)}/jail.json`;

/** Write (or, for the owner's bots, remove) the screen's jail.json. Root-owned and private: the bot never reads it. */
export function writeScreenJail(screenId: string, jail: ScreenJailFile | null): void {
  const file = jailFile(screenId);
  if (!jail) { fs.rmSync(file, { force: true }); return; }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(jail), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
