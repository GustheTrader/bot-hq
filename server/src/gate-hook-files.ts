import fs from 'node:fs';
import path from 'node:path';

/**
 * The hook that makes a Hermes bot of the computer's owner ask the job gate before it runs a command or writes a file
 * (Hermes' `pre_tool_call` shell hook; the answer comes from gate-hook.ts). A running Hermes picks up a changed
 * config.yaml or allowlist within about half a minute, so nothing has to restart for it.
 *
 * It fails closed: no answer, no command. The one exception is a Bot HQ without the gate (an older build put back by
 * a rollback), which answers 404: its bots must not be left unable to run anything.
 */

/** Hermes stops a hook after this many seconds (its own ceiling); Bot HQ answers well before (HOOK_WAIT_MS). */
const HOOK_TIMEOUT_S = 300;
export const GATED_TOOLS = ['terminal', 'execute_code', 'write_file', 'patch'];
const SCRIPT = 'bothq-gate.sh';
const ALLOWLIST = 'shell-hooks-allowlist.json';
const EVENT = 'pre_tool_call';

const script = (conf: string) => `#!/bin/sh
# Written by Bot HQ (server/src/gate-hook-files.ts): asks its job gate about each command. Changes here are overwritten.
no() { printf '{"decision":"block","reason":"%s"}\\n' "$1"; exit 0; }
out=$(curl -q -K '${conf}' -w '\\n%{http_code}') || no "Bot HQ did not answer, so this was not run. Try again in a minute."
case "$(printf '%s\\n' "$out" | tail -n 1)" in
  200) printf '%s\\n' "$out" | sed '$d' ;;
  404) ;; # this Bot HQ has no gate
  *) no "Bot HQ could not check this, so it was not run." ;;
esac
`;

const curlConfig = (url: string, token: string) => `url = "${url}"
header = "authorization: Bearer ${token}"
header = "content-type: application/json"
data-binary = "@-"
silent
max-time = ${HOOK_TIMEOUT_S - 10}
connect-timeout = 5
retry = 4
retry-delay = 3
retry-connrefused
retry-max-time = 60
`;

export const hookCommand = (home: string) => `/bin/sh ${path.join(home, SCRIPT)}`;

/** Whether the hook can run here: it is a shell script that calls curl. BH_GATE_HOOK=0 leaves it out. */
export function hookPossible(home: string, from: NodeJS.ProcessEnv = process.env): boolean {
  if (from.BH_GATE_HOOK === '0' || process.platform === 'win32' || /[\s'"\\]/.test(home)) return false;
  return (from.PATH ?? '').split(path.delimiter).some((d) => d && fs.existsSync(path.join(d, 'curl')));
}

const ours = (h: any) => typeof h?.command === 'string' && h.command.includes(SCRIPT);

/** The bot's settings with the hook in them (or without it); other hooks stay as they are. Returns whether it changed. */
export function setHook(cfg: any, home: string, on: boolean): boolean {
  const before = JSON.stringify(cfg.hooks ?? null);
  const have: any[] = Array.isArray(cfg.hooks?.[EVENT]) ? cfg.hooks[EVENT] : [];
  const rest = have.filter((h) => !ours(h));
  const next = on ? [...rest, { matcher: GATED_TOOLS.join('|'), command: hookCommand(home), timeout: HOOK_TIMEOUT_S, fail_closed: true }] : rest;
  if (next.length) cfg.hooks = { ...(cfg.hooks ?? {}), [EVENT]: next };
  else if (cfg.hooks) { delete cfg.hooks[EVENT]; if (!Object.keys(cfg.hooks).length) delete cfg.hooks; }
  return JSON.stringify(cfg.hooks ?? null) !== before;
}

function put(file: string, content: string) {
  try { if (fs.readFileSync(file, 'utf8') === content) return; } catch { /* not there yet */ }
  fs.writeFileSync(`${file}.tmp`, content, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

/** The script, how it reaches Bot HQ, and Hermes' own consent for it. Written before the settings that name them. */
export function writeHookFiles(home: string, url: string, token: string) {
  const conf = path.join(home, `${SCRIPT}.conf`);
  put(conf, curlConfig(url, token));
  put(path.join(home, SCRIPT), script(conf));
  const file = path.join(home, ALLOWLIST);
  let list: any = {};
  let text: string | null = null;
  try { text = fs.readFileSync(file, 'utf8'); } catch { /* none yet */ }
  // One that cannot be read is Hermes' to sort out: written over, it would lose approvals made by hand.
  if (text !== null) { try { list = JSON.parse(text); } catch { throw new Error(`${file} is not valid JSON`); } }
  const approvals: any[] = Array.isArray(list?.approvals) ? list.approvals : [];
  const command = hookCommand(home);
  if (approvals.some((a) => a?.event === EVENT && a?.command === command)) return;
  put(file, `${JSON.stringify({ ...list, approvals: [...approvals, { event: EVENT, command, approved_at: new Date().toISOString() }] }, null, 2)}\n`);
}
