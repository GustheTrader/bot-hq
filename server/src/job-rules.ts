import path from 'node:path';

/**
 * The gate's rule set: what a bot may do by itself, what it asks the owner about, and what it never does.
 * Pure: a step in, a verdict out (job-gate.ts acts on it).
 *
 *  - `block` holds in every mode, even for a job the owner allowed as a whole.
 *  - `worker` (the Hermes + Pi worker, which nobody watches): only commands known to be harmless run by themselves,
 *    inside its own folder. Anything else asks, and so does anything these rules cannot read.
 *  - `bot` (the owner's own bots, whose routines run all day): only commands known to be risky ask.
 *
 * These read text, they do not contain a program: a bot set on getting around them could. The sandbox (sandbox.ts) is
 * what contains the bots of other accounts.
 */

export interface Step { tool: string; command?: string; path?: string; writes?: boolean }
export interface RuleContext {
  mode: 'worker' | 'bot';
  /** The bot's own folder. */
  folder: string;
  /** Bot HQ's own files (database, keys, settings), as absolute paths. */
  secrets: string[];
}
export interface Verdict { verdict: 'allow' | 'ask' | 'block'; why: string }

const ALLOW: Verdict = { verdict: 'allow', why: '' };
const ask = (why: string): Verdict => ({ verdict: 'ask', why });
const block = (why: string): Verdict => ({ verdict: 'block', why });

const slashes = (s: string) => s.replace(/\\/g, '/');

/** Whether a path lies in the folder (the folder itself counts). */
export function inside(folder: string, p: string): boolean {
  const rel = path.relative(path.resolve(folder), path.resolve(folder, p));
  return rel === '' || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..');
}

// ---------- never ----------

const NEVER: [RegExp, string][] = [
  [/\brm\s+(?:-\S+\s+)*(?:--\s+)?["']?\/(?:\*|(?:bin|boot|dev|etc|home|lib|lib64|opt|proc|root|sbin|srv|sys|usr|var)\/?\*?)?["']?(?=\s|$|[;&|)])/, 'it would delete the computer’s own files'],
  [/\bmkfs(?:\.\w+)?\b|\bwipefs\b/, 'it would erase a disk'],
  [/\bdd\b[^;&|\n]*\bof=\/dev\/(?!null\b)|>\s*\/dev\/(?:sd|vd|nvme|xvd)/, 'it would write over a disk'],
  [/(?:^|[;&|(\n]|\bsudo)\s*(?:shutdown|reboot|halt|poweroff)\b/, 'it would switch the computer off'],
  [/:\s*\(\s*\)\s*\{\s*:\s*\|\s*:/, 'it would jam the computer'],
];

// ---------- what the owner's own bots ask about ----------

const SIGN_IN: [RegExp, string] = [/authorized_keys\b|\/etc\/(?:sudoers|passwd|shadow|ssh)\b/, 'it touches who can sign in to the computer'];
const RISKY: [RegExp, string][] = [
  [/\brm\s+[^;&|\n]*(?:-[a-zA-Z]*[rR]|--recursive)[^;&|\n]*\s["']?(?:~|\.\.|\$|\/(?!tmp\/\w)|\*|\.\/?(?=["'\s;&|]|$))/, 'it deletes whole folders outside the bot’s own work'],
  [/\bfind\b[^;&|\n]*\s-delete\b/, 'it deletes every file it finds'],
  [/\bgit\b[^;&|\n]*\bpush\b[^;&|\n]*(?:\s-f\b|--force|--delete|--mirror|\s\+\S|\b(?:main|master)\b)/, 'it changes the main branch, or overwrites or deletes pushed work'],
  [/\bgh\s+(?:pr\s+merge|repo\s+(?:delete|archive|edit)|release\s+(?:create|delete)|secret|workflow\s+run)\b/, 'it changes something on GitHub that others rely on'],
  [/\bgh\s+api\b[^;&|\n]*(?:-X|--method)[\s=]*["']?(?:POST|PUT|PATCH|DELETE)/i, 'it changes something on GitHub'],
  [/\bsupervisorctl\b[^;&|\n]*\b(?:stop|restart|shutdown|remove|reload|update)\b|\bsystemctl\b[^;&|\n]*\b(?:stop|restart|disable|mask|kill)\b|\bservice\s+\S+\s+(?:stop|restart)\b/, 'it stops or restarts a service on the computer'],
  [/\b(?:pkill|killall)\b/, 'it ends programs by name, which can catch the wrong ones'],
  [/\b(?:docker|podman)\b[^;&|\n]*\b(?:prune|rm|rmi|kill|stop|down)\b/, 'it stops or deletes containers'],
  [/\bdrop\s+(?:table|database|schema)\b|\btruncate\s+(?:table\s+)?["'`]?\w+["'`]?\s*(?:;|["']|$)/i, 'it deletes a database or a table'],
  [/\bdelete\s+from\s+["'`]?[\w.]+["'`]?\s*(?:;|["']|$)/i, 'it empties a database table'],
  [/\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+)?(?:\/\S*\/)?(?:ba|z|da)?sh\b/, 'it runs a script straight from the internet'],
  [/\b(?:npm|pnpm|yarn)\s+publish\b|\btwine\s+upload\b|\bwrangler\b[^;&|\n]*\b(?:deploy|delete|publish)\b|\bvercel\b[^;&|\n]*--prod\b|\bterraform\s+(?:apply|destroy)\b/, 'it publishes or changes something live'],
  [/\b(?:chmod|chown)\s+[^;&|\n]*-[a-zA-Z]*R[^;&|\n]*\s["']?[/~]/, 'it changes who can use many files'],
  [/\bcrontab\s+(?!-l\b)|\b(?:userdel|useradd|usermod|passwd|visudo)\b|\b(?:iptables|ufw)\s/, 'it changes how the computer is set up'],
  SIGN_IN,
];

// ---------- reading a shell command ----------

interface Parsed { commands: string[][]; redirects: string[]; problem: string | null }

/** Splits a command line into its simple commands. Anything beyond plain words and quotes is a `problem`. */
export function parseShell(text: string): Parsed {
  const out: Parsed = { commands: [], redirects: [], problem: null };
  let words: string[] = [];
  let word: string | null = null;
  let redirect = false;
  const endWord = () => {
    if (word === null) return;
    if (redirect) { out.redirects.push(word); redirect = false; } else words.push(word);
    word = null;
  };
  const endCommand = () => { endWord(); if (redirect) out.problem ??= 'it has an unfinished redirect'; if (words.length) out.commands.push(words); words = []; };
  const src = text.replace(/\r\n/g, '\n');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) { out.problem ??= 'its quotes do not close'; break; }
      word = (word ?? '') + src.slice(i + 1, end);
      i = end;
    } else if (ch === '"') {
      let j = i + 1;
      let s = '';
      for (; j < src.length && src[j] !== '"'; j++) {
        if (src[j] === '\\' && j + 1 < src.length) { s += src[++j]; continue; }
        if (src[j] === '$' || src[j] === '`') out.problem ??= 'it runs or reads something that only shows while it runs';
        s += src[j];
      }
      if (j >= src.length) { out.problem ??= 'its quotes do not close'; break; }
      word = (word ?? '') + s;
      i = j;
    } else if (ch === '\\') {
      if (src[i + 1] === '\n') { i++; continue; }
      word = (word ?? '') + (src[++i] ?? '');
    } else if (ch === '$' || ch === '`') {
      out.problem ??= 'it runs or reads something that only shows while it runs';
      word = (word ?? '') + ch;
    } else if (ch === '{' || ch === '}' || ch === '(' || ch === ')') {
      out.problem ??= 'it uses shell grouping';
      endWord();
    } else if (ch === '#' && word === null) {
      while (i + 1 < src.length && src[i + 1] !== '\n') i++;
    } else if (ch === '>' || ch === '<') {
      if (word !== null && /^\d+$/.test(word)) word = null; else endWord();
      if (ch === '<' && (src[i + 1] === '<' || src[i + 1] === '>')) out.problem ??= 'it uses a here-document';
      if (src[i + 1] === '>' || src[i + 1] === '|') i++;
      if (src[i + 1] === '&') {
        const m = /^&(\d|-)/.exec(src.slice(i + 1));
        if (m) { i += m[0].length; continue; }
        i++;
      }
      redirect = true;
    } else if (ch === '&' && src[i + 1] === '>') {
      endWord();
      i++;
      if (src[i + 1] === '>') i++;
      redirect = true;
    } else if (ch === ';' || ch === '|' || ch === '&' || ch === '\n') {
      endCommand();
    } else if (/\s/.test(ch)) endWord();
    else word = (word ?? '') + ch;
  }
  endCommand();
  return out;
}

// ---------- what the worker does by itself ----------

/** Programs that only read, or write plainly inside the folder. A pattern lists the arguments that make one ask. */
const HARMLESS: Record<string, RegExp | null> = {
  ls: null, pwd: null, echo: null, printf: null, cat: null, head: null, tail: null, wc: null, uniq: null, cut: null, tr: null,
  nl: null, tac: null, paste: null, comm: null, join: null, fold: null, column: null, diff: null, cmp: null, stat: null, du: null,
  df: null, basename: null, dirname: null, realpath: null, readlink: null, true: null, false: null, test: null, '[': null,
  sleep: null, seq: null, which: null, whoami: null, uname: null, md5sum: null, sha256sum: null, file: /^(-C|--compile)/,
  grep: null, egrep: null, fgrep: null, jq: null, mkdir: null, touch: null, cp: null, mv: null, tee: null,
  date: /^(-s|--set)/, sort: /^--compress-program/, rg: /^(--pre|--hostname-bin)/,
  find: /^-(delete|exec|execdir|ok|okdir|fprint|fprintf|fprint0|fls)$/,
};
/** Their arguments are text, not files. */
const TEXT_ONLY = new Set(['echo', 'printf', 'true', 'false', 'sleep', 'seq', 'which', 'basename', 'dirname', 'tr']);

/** Whether an argument may name something outside the folder (or cannot be told). */
function leaves(folder: string, arg: string): boolean {
  if (arg === '/dev/null' || arg === '/dev/stdout' || arg === '/dev/stderr') return false;
  const names = [arg];
  if (arg.startsWith('-')) names.push(arg.slice(2));
  if (arg.includes('=')) names.push(arg.slice(arg.indexOf('=') + 1));
  return names.some((n) => {
    const s = slashes(n);
    if (s.startsWith('~')) return true;
    // `..`, or a pattern such as `.*` that can match it.
    if (s.split('/').some((part) => part === '..' || (part.startsWith('.') && /[*?[]/.test(part)))) return true;
    return (s.startsWith('/') || /^[a-zA-Z]:/.test(s)) && !inside(folder, n);
  });
}

function judgeWorkerCommand(command: string, folder: string): Verdict {
  const p = parseShell(command);
  if (p.problem) return ask(p.problem);
  if (!p.commands.length) return p.redirects.length ? ask('it only writes a file') : ALLOW;
  for (const file of p.redirects) if (leaves(folder, file)) return ask('it reads or writes outside its folder');
  for (const [name, ...args] of p.commands) {
    if (name === 'env' && !args.length) continue;
    if (name === 'cd') {
      if (args.length !== 1 || args[0].startsWith('-') || leaves(folder, args[0])) return ask('it leaves its folder');
      continue;
    }
    // Printing a range of lines is all of sed that runs by itself: its scripts can also write files and run commands.
    if (name === 'sed') {
      if (args[0] !== '-n' || !/^\d+(,(\d+|\$))?p$/.test(args[1] ?? '') || args.slice(2).some((a) => a.startsWith('-') || leaves(folder, a))) return ask('it uses sed for more than showing lines');
      continue;
    }
    if (!Object.hasOwn(HARMLESS, name)) return ask(`it runs ${name.slice(0, 60)}`);
    const no = HARMLESS[name];
    // `*` could turn into a file named like one of those arguments.
    if (no && (name === 'find' ? args.slice(0, 1) : args).some((a) => /^[*?[]/.test(a))) return ask(`it hands ${name} whatever files are there`);
    if (no && args.some((a) => no.test(a))) return ask(`it uses ${name} to change or run something`);
    if (!TEXT_ONLY.has(name) && args.some((a) => leaves(folder, a))) return ask('it reaches outside its folder');
  }
  return ALLOW;
}

// ---------- the verdict ----------

/** Whether some text names one of Bot HQ's own files. */
const names = (text: string, files: string[]) => { const t = slashes(text).toLowerCase(); return files.some((f) => t.includes(slashes(f).toLowerCase())); };

export function judge(step: Step, ctx: RuleContext): Verdict {
  if (step.command !== undefined) {
    const command = step.command;
    for (const [re, why] of NEVER) if (re.test(command)) return block(why);
    if (names(command, ctx.secrets)) return ctx.mode === 'worker' ? block('it reaches for Bot HQ’s own database or keys') : ask('it reaches for Bot HQ’s own database or keys');
    if (ctx.mode === 'worker') return judgeWorkerCommand(command, ctx.folder);
    // The bot's own folder written out in full is its own work, as `./` is.
    const near = command.replaceAll(`${ctx.folder}/`, './').replace(/\.\/(?=\S*\.\.)/g, '/');
    for (const [re, why] of RISKY) if (re.test(near)) return ask(why);
    return ALLOW;
  }
  if (step.path !== undefined) {
    const full = path.resolve(ctx.folder, step.path);
    if (names(full, ctx.secrets) || names(step.path, ctx.secrets)) return ctx.mode === 'worker' ? block('it reaches for Bot HQ’s own database or keys') : ask('it reaches for Bot HQ’s own database or keys');
    if (ctx.mode === 'worker') return leaves(ctx.folder, step.path) ? ask(`it ${step.writes ? 'writes' : 'reads'} a file outside its folder`) : ALLOW;
    if (step.writes && SIGN_IN[0].test(slashes(full))) return ask(SIGN_IN[1]);
    return ALLOW;
  }
  // A worker tool these rules do not know is asked about; the owner's bots have their own rules for app tools (tools.ts).
  return ctx.mode === 'worker' ? ask(`it uses ${step.tool}, which the gate does not know`) : ALLOW;
}
