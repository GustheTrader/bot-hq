import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { Cron } from 'croner';
import { db, now } from './db.js';
import { banksForUser, bankById } from './memory-banks.js';
import { exportBanks, looksSecret, safeName } from './obsidian.js';
import { cancelDeviceLogin, deviceStatus, startDeviceLoginFor, type DeviceState } from './github-device.js';
import { accountDir, accountGhDir } from './account-github.js';
import { backupParts } from './store.js';

/**
 * Backups of each person's bots to a private GitHub repo in the person's own GitHub account (one repo per person,
 * one folder per bot): every bot's settings and instructions, memories, skills and chat threads, plus the Hindsight
 * memory banks as linked notes (the same export as the Obsidian vault, so the repo opens in Obsidian too).
 *
 * The person signs in to GitHub with gh's device code (github.com/login/device), into a gh config folder of their
 * own; git pushes through `gh auth git-credential` from that folder, so Bot HQ never reads the token. Pushes run on
 * a schedule the person picks (off, hourly, daily, weekly) or on demand. The repo must be private: a public one is
 * refused, never pushed to. Push only, for now: nothing is read back from the repo.
 */

export type Schedule = 'off' | 'hourly' | 'daily' | 'weekly';
/** `trace`: chats plus each tool step, per month (off for the account backup unless a bot's backup routine asks). */
export interface Include { memory: boolean; hindsight: boolean; threads: boolean; skills: boolean; trace: boolean }
export interface BackupConfig { repo: string; schedule: Schedule; hour: number; weekday: number; timezone: string; include: Include }
export interface BackupStatus {
  connected: string | null;
  device: DeviceState;
  config: BackupConfig;
  repoUrl: string | null;
  running: boolean;
  nextAt: number | null;
  last: { at: number; status: 'ok' | 'unchanged' | 'error'; error: string | null; commit: string | null; files: number; note: string | null } | null;
}

export class BackupError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 400) { super(message); }
}

export const DEFAULT_REPO = 'bothq-backup';
const DEFAULT_INCLUDE: Include = { memory: true, hindsight: true, threads: true, skills: true, trace: false };
/** Most chat messages written per bot (the newest). */
const MAX_MESSAGES = 20_000;
const WITHHELD = '[withheld: looked like a key or token]';

db.exec(`
CREATE TABLE IF NOT EXISTS github_backups (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  repo TEXT NOT NULL DEFAULT '${DEFAULT_REPO}',
  schedule TEXT NOT NULL DEFAULT 'off',
  hour INTEGER NOT NULL DEFAULT 2,
  weekday INTEGER NOT NULL DEFAULT 0,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  include TEXT NOT NULL DEFAULT '{}',
  account TEXT,
  last_at INTEGER,
  last_status TEXT,
  last_error TEXT,
  last_commit TEXT,
  last_files INTEGER,
  last_note TEXT
);
`);

// ---------- where things live ----------

const safeId = (userId: string) => {
  if (!/^[\w-]{1,64}$/.test(userId)) throw new BackupError('Bad account id.');
  return userId;
};
// The account's own GitHub sign-in is shared with its bots (account-github.ts); the backup repo sits beside it.
export const ghDir = (userId: string) => accountGhDir(safeId(userId));
export const repoDir = (userId: string) => path.join(accountDir(safeId(userId)), 'repo');
const ghEnv = (userId: string): Record<string, string> => ({ GH_CONFIG_DIR: ghDir(userId), GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' });

// ---------- running gh and git (swappable in tests) ----------

export interface RunResult { code: number; stdout: string; stderr: string }
export type Runner = (cmd: string, args: string[], opts: { cwd?: string; env: Record<string, string> }) => Promise<RunResult>;
const realRunner: Runner = (cmd, args, opts) => new Promise((resolve) => {
  execFile(cmd, args, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
    resolve({ code: err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0, stdout: String(stdout), stderr: String(stderr || (err && !(err as any).code ? err.message : '')) });
  });
});
let runner: Runner = realRunner;
export function setRunnerForTests(r: Runner | null) { runner = r ?? realRunner; }
let hindsightExport: typeof exportBanks = exportBanks;
export function setHindsightExportForTests(f: typeof exportBanks | null) { hindsightExport = f ?? exportBanks; }

/** git with the person's GitHub sign-in as its only credential helper. */
const git = (userId: string, args: string[], cwd?: string, extra: Record<string, string> = {}) =>
  runner('git', ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', ...args], { cwd, env: { ...ghEnv(userId), ...extra } });
const gh = (userId: string, args: string[]) => runner('gh', args, { env: ghEnv(userId) });
const firstLine = (r: RunResult) => (r.stderr || r.stdout).trim().split('\n').filter(Boolean).pop()?.slice(0, 200) ?? '';

// ---------- settings ----------

function row(userId: string): any {
  return db.prepare('SELECT * FROM github_backups WHERE user_id=?').get(userId);
}

export function getConfig(userId: string): BackupConfig {
  const r = row(userId);
  let include = DEFAULT_INCLUDE;
  try { include = { ...DEFAULT_INCLUDE, ...(r?.include ? JSON.parse(r.include) : {}) }; } catch { /* default */ }
  return { repo: r?.repo ?? DEFAULT_REPO, schedule: (r?.schedule ?? 'off') as Schedule, hour: r?.hour ?? 2, weekday: r?.weekday ?? 0, timezone: r?.timezone ?? 'UTC', include };
}

const validTz = (tz: string) => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; } };

export function saveConfig(userId: string, input: Partial<Record<keyof BackupConfig, unknown>>): BackupConfig {
  const cur = getConfig(userId);
  const next: BackupConfig = { ...cur, include: { ...cur.include } };
  if (input.repo !== undefined) {
    const repo = String(input.repo).trim();
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(repo) || /^\.+$/.test(repo)) throw new BackupError('A repo name uses letters, numbers, dots, dashes and underscores (up to 100).');
    next.repo = repo;
  }
  if (input.schedule !== undefined) {
    if (!['off', 'hourly', 'daily', 'weekly'].includes(String(input.schedule))) throw new BackupError('Pick off, hourly, daily or weekly.');
    next.schedule = input.schedule as Schedule;
  }
  if (input.hour !== undefined) {
    const h = Number(input.hour);
    if (!Number.isInteger(h) || h < 0 || h > 23) throw new BackupError('The hour is 0-23.');
    next.hour = h;
  }
  if (input.weekday !== undefined) {
    const d = Number(input.weekday);
    if (!Number.isInteger(d) || d < 0 || d > 6) throw new BackupError('The weekday is 0 (Sunday) to 6.');
    next.weekday = d;
  }
  if (input.timezone !== undefined) {
    const tz = String(input.timezone);
    if (!validTz(tz)) throw new BackupError('Unknown time zone.');
    next.timezone = tz;
  }
  // A different repo starts from a fresh local copy, never while a backup is using the current one.
  if (next.repo !== cur.repo && running.has(userId)) throw new BackupError('Wait for the backup that is running to finish.', 409);
  if (input.include !== undefined && input.include && typeof input.include === 'object') {
    for (const k of Object.keys(DEFAULT_INCLUDE) as (keyof Include)[]) {
      const v = (input.include as Record<string, unknown>)[k];
      if (typeof v === 'boolean') next.include[k] = v;
    }
  }
  db.prepare(`INSERT INTO github_backups(user_id, repo, schedule, hour, weekday, timezone, include) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET repo=excluded.repo, schedule=excluded.schedule, hour=excluded.hour, weekday=excluded.weekday, timezone=excluded.timezone, include=excluded.include`)
    .run(userId, next.repo, next.schedule, next.hour, next.weekday, next.timezone, JSON.stringify(next.include));
  // A different repo starts from a fresh local copy.
  if (next.repo !== cur.repo) fs.rmSync(repoDir(userId), { recursive: true, force: true });
  reschedule(userId);
  return next;
}

/** The cron expression for a schedule (minute 0 of the chosen hour), or null when it is off. */
export function cronFor(c: Pick<BackupConfig, 'schedule' | 'hour' | 'weekday'>): string | null {
  if (c.schedule === 'hourly') return '0 * * * *';
  if (c.schedule === 'daily') return `0 ${c.hour} * * *`;
  if (c.schedule === 'weekly') return `0 ${c.hour} * * ${c.weekday}`;
  return null;
}

// ---------- GitHub account ----------

export function connect(userId: string) {
  fs.mkdirSync(ghDir(userId), { recursive: true, mode: 0o700 });
  return startDeviceLoginFor(`user:${userId}`, ghEnv(userId));
}

export function cancelConnect(userId: string) { cancelDeviceLogin(`user:${userId}`); }

/** The signed-in GitHub login and numeric id, or null when this person has not connected GitHub. */
export async function account(userId: string): Promise<{ login: string; id: string } | null> {
  if (!fs.existsSync(ghDir(userId))) return null;
  const r = await gh(userId, ['api', 'user', '--jq', '.login + " " + (.id|tostring)']);
  if (r.code !== 0) return null;
  const [login, id] = r.stdout.trim().split(/\s+/);
  if (!login || !/^[A-Za-z0-9-]{1,39}$/.test(login)) return null;
  const was = row(userId)?.account ?? null;
  db.prepare('INSERT INTO github_backups(user_id, account) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET account=excluded.account').run(userId, login);
  // Just connected: a schedule picked beforehand starts now.
  if (was !== login) reschedule(userId);
  return { login, id: id ?? '' };
}

export async function disconnect(userId: string) {
  if (running.has(userId)) throw new BackupError('Wait for the backup that is running to finish.', 409);
  cancelConnect(userId);
  await gh(userId, ['auth', 'logout', '--hostname', 'github.com']).catch(() => null);
  // Only GitHub's own folders: the account's model sign-ins live beside them (user-models.ts).
  for (const dir of [ghDir(userId), repoDir(userId)]) fs.rmSync(dir, { recursive: true, force: true });
  db.prepare('UPDATE github_backups SET account=NULL, schedule=? WHERE user_id=?').run('off', userId);
  reschedule(userId);
}

// ---------- what goes in the repo ----------

const redact = (text: string) => text.split('\n').map((l) => (looksSecret(l) ? WITHHELD : l)).join('\n');
/** A one-line field (name, label, author…): withheld whole when it looks like a key or token. */
const field = (v: unknown) => { const s = String(v ?? ''); return looksSecret(s) ? WITHHELD : s; };
const iso = (t: number) => new Date(t).toISOString();
const day = (t: number) => iso(t).slice(0, 16).replace('T', ' ');
const idPiece = (id: unknown) => String(id).replace(/[^A-Za-z0-9]/g, '').slice(-6);

/** A file or folder name not used yet (compared without case): the base, else base + id piece, else numbered. */
function uniqueName(base: string, id: unknown, used: Set<string>): string {
  let name = base;
  for (let n = 1; used.has(name.toLowerCase()); n++) name = n === 1 ? `${base} (${idPiece(id)})` : `${base} (${idPiece(id)}-${n})`;
  used.add(name.toLowerCase());
  return name;
}

/** The bot settings that reproduce it (never keys or tokens: those live elsewhere and are not exported). */
const SETTINGS = ['mode', 'is_primary', 'effort', 'harness', 'harness_model', 'model', 'provider', 'code_mode', 'voice', 'voice_speed', 'voice_language', 'voice_engine', 'avatar_shape', 'avatar_color', 'space_id', 'pinned'] as const;

/**
 * The files for every bot, keyed by path under the repo: bots/<name>/bot.md, memories.md, skills/<name>.md and
 * threads/<YYYY-MM>.md. Folder names come from bot names (made unique; a name that looks like a key uses the id).
 * Anything that looks like a key or token is withheld: line by line in text, whole in one-line fields.
 */
/**
 * The files for each bot (or only `opts.only`). A bot's backup routine adds its parts to the account's choice
 * (`opts.per`), so an account backup never drops what a routine pushed. Folder names are worked out across all
 * the bots either way, so one bot's folder is the same in both.
 */
export function botFiles(userId: string, include: Include, opts: { only?: string; per?: Map<string, Partial<Include>> } = {}): Map<string, string> {
  const out = new Map<string, string>();
  const bots = db.prepare("SELECT * FROM bots WHERE user_id=? ORDER BY created_at").all(userId) as any[];
  const used = new Set<string>();
  for (const b of bots) {
    if (b.hidden) continue;
    const name = field(b.name);
    const folder = uniqueName(name === WITHHELD ? `bot ${idPiece(b.id)}` : safeName(name), b.id, used);
    if (opts.only && b.id !== opts.only) continue;
    const dir = `bots/${folder}`;
    const extra = opts.per?.get(b.id) ?? {};
    const inc: Include = { ...include };
    for (const k of Object.keys(extra) as (keyof Include)[]) if (extra[k]) inc[k] = true;
    const kind = b.kind === 'team' ? 'team' : 'bot';
    const settings = SETTINGS.filter((k) => b[k] !== undefined && b[k] !== null && b[k] !== '').map((k) => `${k}: ${JSON.stringify(typeof b[k] === 'string' ? field(b[k]) : b[k])}`);
    out.set(`${dir}/bot.md`, [
      '---', `id: ${b.id}`, `kind: ${kind}`, `name: ${JSON.stringify(name)}`, `label: ${JSON.stringify(field(b.label))}`, ...settings, '---', '',
      `# ${name}`, '', b.description ? `${redact(b.description)}\n` : '', '## Instructions', '', redact(b.instructions || '(none)'), '',
    ].join('\n'));

    if (inc.memory) {
      const mems = db.prepare('SELECT text, created_at FROM memories WHERE bot_id=? ORDER BY created_at').all(b.id) as any[];
      out.set(`${dir}/memories.md`, [`# What ${name} remembers`, '', ...(mems.length ? mems.map((m) => `- ${redact(String(m.text)).replace(/\n+/g, ' ')} (${iso(m.created_at).slice(0, 10)})`) : ['(nothing yet)']), ''].join('\n'));
    }
    if (inc.skills) {
      const skills = db.prepare('SELECT * FROM skills WHERE bot_id=? ORDER BY name').all(b.id) as any[];
      const names = new Set<string>();
      for (const s of skills) {
        const sName = field(s.name);
        const file = uniqueName(sName === WITHHELD ? `skill ${idPiece(s.id)}` : safeName(sName), s.id, names);
        out.set(`${dir}/skills/${file}.md`, ['---', `name: ${JSON.stringify(sName)}`, ...(s.description ? [`description: ${JSON.stringify(field(s.description))}`] : []), '---', '', redact(String(s.body)), ''].join('\n'));
      }
    }
    if (inc.threads) {
      const rows = (db.prepare("SELECT body, created_at FROM rows WHERE bot_id=? AND kind='message' ORDER BY created_at DESC, seq DESC LIMIT ?").all(b.id, MAX_MESSAGES) as any[]).reverse();
      const byMonth = new Map<string, string[]>();
      for (const r of rows) {
        let m: any;
        try { m = JSON.parse(r.body); } catch { continue; }
        const text = typeof m?.text === 'string' ? m.text.trim() : '';
        if (!text) continue;
        const who = field(m.role === 'user' ? (m.author || 'You') : m.role === 'assistant' ? (m.author || name) : (m.author || m.role || 'Note'));
        const month = iso(r.created_at).slice(0, 7);
        (byMonth.get(month) ?? byMonth.set(month, []).get(month)!).push(`### ${day(r.created_at)} · ${who}\n\n${redact(text)}\n`);
      }
      for (const [month, parts] of byMonth) out.set(`${dir}/threads/${month}.md`, [`# ${name}: ${month}`, '', ...parts].join('\n'));
    }
    if (inc.trace) for (const [month, text] of traceFiles(b.id, name)) out.set(`${dir}/trace/${month}.md`, text);
  }
  return out;
}

const MAX_TRACE = 20_000;

/** A bot's trace, one file per month: what was said, and each tool it used with its short result (never its arguments). */
function traceFiles(botId: string, name: string): Map<string, string> {
  const rows = (db.prepare("SELECT kind, body, created_at FROM rows WHERE bot_id=? AND kind IN ('message','tool-call') ORDER BY created_at DESC, seq DESC LIMIT ?").all(botId, MAX_TRACE) as any[]).reverse();
  const byMonth = new Map<string, string[]>();
  for (const r of rows) {
    let m: any;
    try { m = JSON.parse(r.body); } catch { continue; }
    let line = '';
    if (r.kind === 'message') {
      const text = typeof m?.text === 'string' ? m.text.trim() : '';
      if (!text) continue;
      const who = field(m.role === 'user' ? (m.from?.name || m.author || 'You') : (m.author || name));
      line = `### ${day(r.created_at)} · ${who}\n\n${redact(text)}\n`;
    } else {
      const summary = typeof m?.summary === 'string' && m.summary.trim() ? `: ${redact(m.summary.trim().replace(/\s+/g, ' ').slice(0, 300))}` : '';
      line = `- ${day(r.created_at)} · tool ${field(m?.label || m?.name || 'tool')} (${field(m?.name ?? '')}) · ${field(m?.status ?? '')}${summary}\n`;
    }
    const month = iso(r.created_at).slice(0, 7);
    (byMonth.get(month) ?? byMonth.set(month, []).get(month)!).push(line);
  }
  return new Map([...byMonth].map(([month, parts]) => [month, [`# ${name}: trace ${month}`, '', 'What was said, and each tool step with its result.', '', ...parts].join('\n')]));
}

/** What each bot's enabled backup routine adds to the account backup. */
function routineParts(userId: string): Map<string, Partial<Include>> {
  const out = new Map<string, Partial<Include>>();
  for (const r of db.prepare("SELECT r.bot_id, r.prompt FROM routines r JOIN bots b ON b.id=r.bot_id WHERE b.user_id=? AND r.action='github-backup' AND r.enabled=1").all(userId) as any[]) {
    const p = backupParts(r.prompt);
    const cur = out.get(r.bot_id) ?? {};
    out.set(r.bot_id, { memory: cur.memory || p.memory, skills: cur.skills || p.skills, trace: cur.trace || p.trace });
  }
  return out;
}

function readme(login: string, cfg: BackupConfig): string {
  const what = [cfg.include.memory && 'memories', cfg.include.skills && 'skills', cfg.include.threads && 'chat threads', cfg.include.trace && 'traces', cfg.include.hindsight && 'Hindsight memory banks'].filter(Boolean).join(', ');
  return [
    '# Bot HQ backup', '',
    `Backups of ${login}'s bots from Bot HQ: each bot's settings and instructions, ${what}.`, '',
    '- `bots/<bot>/` one folder per bot (and team): `bot.md`, `memories.md`, `skills/`, `threads/<month>.md`, `trace/<month>.md` (chats and tool steps)',
    '- `Memory/` the Hindsight banks as linked notes (open the repo as an Obsidian vault to browse them)', '',
    'Written by Bot HQ on each backup; edits to these files are overwritten. Lines that looked like a key or token are withheld.', '',
  ].join('\n');
}

// ---------- the backup ----------

const running = new Set<string>();
/** Backups in progress, so a restart can wait for them. */
export const backupsRunning = () => running.size;

function setLast(userId: string, status: 'ok' | 'unchanged' | 'error', fields: { error?: string | null; commit?: string | null; files?: number; note?: string | null }) {
  db.prepare(`INSERT INTO github_backups(user_id, last_at, last_status, last_error, last_commit, last_files, last_note) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET last_at=excluded.last_at, last_status=excluded.last_status, last_error=excluded.last_error, last_commit=COALESCE(excluded.last_commit, github_backups.last_commit), last_files=excluded.last_files, last_note=excluded.last_note`)
    .run(userId, now(), status, fields.error ?? null, fields.commit ?? null, fields.files ?? 0, fields.note ?? null);
}

/**
 * Refuses a checkout that holds a symbolic link anywhere outside .git: one pulled from GitHub could otherwise point
 * a write at a file elsewhere on the computer.
 */
export function assertNoLinks(root: string, rel = '') {
  for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    if (!rel && e.name === '.git') continue;
    const sub = rel ? `${rel}/${e.name}` : e.name;
    if (e.isSymbolicLink()) throw new BackupError(`The repo has a symbolic link at ${sub}. Backups don't write through links: remove it on GitHub.`, 409);
    if (e.isDirectory()) assertNoLinks(root, sub);
  }
}

const GENERATED = /^---\r?\n(?:.*\r?\n)*?generated: bot-hq\r?\n/;

/** Removes the Hindsight export (notes Bot HQ wrote: `generated: bot-hq`) and leaves anyone's own files in Memory/. */
export function removeGenerated(dir: string) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      removeGenerated(p);
      if (!fs.readdirSync(p).length) fs.rmdirSync(p);
    } else if (e.isFile() && e.name.endsWith('.md') && GENERATED.test(fs.readFileSync(p, 'utf8').slice(0, 4000))) {
      fs.rmSync(p);
    }
  }
}

/** Writes the files under `root`, replacing what is under bots/ (so deleted bots and skills disappear). Owner-only permissions. */
/** Writes the files, first clearing `clear` (all of bots/, or one bot's folder) so removed things go too. */
function writeTree(root: string, files: Map<string, string>, clear = 'bots') {
  assertNoLinks(root);
  fs.rmSync(path.join(root, ...clear.split('/')), { recursive: true, force: true });
  for (const [rel, text] of files) {
    const file = path.join(root, ...rel.split('/'));
    if (!path.resolve(file).startsWith(path.resolve(root) + path.sep)) continue; // never outside the repo
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, text, { mode: 0o600 });
  }
}

/**
 * One backup now: make sure the private repo exists, write the files, commit and push. Never two at once per person.
 * With `opts.botId` only that bot's folder is written (a bot's backup routine, with `opts.include` added to the
 * account's choice); the account's own last-backup status is left alone.
 */
export async function runBackup(userId: string, opts: { botId?: string; include?: Partial<Include> } = {}): Promise<NonNullable<BackupStatus['last']>> {
  if (running.has(userId)) throw new BackupError('A backup is already running.', 409);
  running.add(userId);
  try {
    const cfg = getConfig(userId);
    const who = await account(userId);
    if (!who) throw new BackupError('Connect GitHub first.', 409);
    const full = `${who.login}/${cfg.repo}`;

    // The repo: created private if missing; never pushed to when it is public.
    const view = await gh(userId, ['repo', 'view', full, '--json', 'isPrivate,url,defaultBranchRef']);
    let branch = 'main';
    if (view.code !== 0) {
      if (!/could not resolve|not found|404/i.test(view.stderr + view.stdout)) throw new BackupError(`GitHub: ${firstLine(view)}`);
      const made = await gh(userId, ['repo', 'create', full, '--private', '--description', 'Bot HQ backup: bot memory, Hindsight, threads and skills']);
      if (made.code !== 0) throw new BackupError(`Could not create ${full}: ${firstLine(made)}`);
    } else {
      let info: any = null;
      try { info = JSON.parse(view.stdout); } catch { /* checked below */ }
      if (!info || info.isPrivate !== true) throw new BackupError(`${full} is public. Backups only go to a private repo: make it private on GitHub or pick another name.`, 409);
      // Back up to the branch GitHub shows (an existing repo may not use main).
      const def = info.defaultBranchRef?.name;
      if (typeof def === 'string' && /^[\w./-]{1,100}$/.test(def) && !def.includes('..')) branch = def;
    }

    // The local copy, on top of whatever is on GitHub (so edits made there don't block the push).
    const dir = repoDir(userId);
    const url = `https://github.com/${full}.git`;
    if (!fs.existsSync(path.join(dir, '.git'))) {
      fs.rmSync(dir, { recursive: true, force: true });
      // The copy holds the same private data as the repo: only the server's own user may read it.
      fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
      fs.chmodSync(path.dirname(dir), 0o700);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const args of [['init', '-q', '-b', branch], ['remote', 'add', 'origin', url]]) {
        const r = await git(userId, args, dir);
        if (r.code !== 0) throw new BackupError(`git ${args[0]}: ${firstLine(r)}`);
      }
    } else {
      await git(userId, ['remote', 'set-url', 'origin', url], dir);
    }
    const fetched = await git(userId, ['fetch', '-q', 'origin', branch], dir);
    if (fetched.code === 0) {
      const reset = await git(userId, ['reset', '-q', '--hard', 'FETCH_HEAD'], dir);
      if (reset.code !== 0) throw new BackupError(`git reset: ${firstLine(reset)}`);
    } else if (!/couldn't find remote ref|could not find remote ref|no such ref/i.test(fetched.stderr)) {
      throw new BackupError(`Could not read ${full}: ${firstLine(fetched)}`);
    } // else: a new, empty repo.

    const per = routineParts(userId);
    if (opts.botId) per.set(opts.botId, { ...(per.get(opts.botId) ?? {}), ...opts.include });
    const files = botFiles(userId, cfg.include, { per, only: opts.botId });
    let note: string | null = null;
    if (opts.botId) {
      const folder = [...files.keys()][0]?.split('/').slice(0, 2).join('/');
      if (!folder) throw new BackupError('That bot is not backed up (it is hidden or gone).', 404);
      writeTree(dir, files, folder);
    } else {
    files.set('README.md', readme(who.login, cfg));
    writeTree(dir, files);
    if (cfg.include.hindsight) {
      try {
        const banks = banksForUser(userId).map((b) => bankById(userId, b.id)).filter((b): b is NonNullable<typeof b> => !!b);
        const res = await hindsightExport(dir, userId, banks);
        const unreadable = res.banks.reduce((n, b) => n + b.unreadable, 0);
        if (unreadable) note = `${unreadable} Hindsight entit${unreadable === 1 ? 'y' : 'ies'} could not be read; their last copy was kept.`;
      } catch (e: any) {
        note = `Hindsight could not be read (${String(e?.message ?? e).slice(0, 120)}); the rest was backed up.`;
      }
    } else {
      removeGenerated(path.join(dir, 'Memory'));
    }
    }

    const add = await git(userId, ['add', '-A'], dir);
    if (add.code !== 0) throw new BackupError(`git add: ${firstLine(add)}`);
    const diff = await git(userId, ['diff', '--cached', '--quiet'], dir);
    if (diff.code === 0) {
      const last = { at: now(), status: 'unchanged' as const, error: null, commit: null, files: files.size, note };
      if (!opts.botId) setLast(userId, 'unchanged', last);
      return last;
    }
    const author = { GIT_AUTHOR_NAME: who.login, GIT_AUTHOR_EMAIL: `${who.id ? `${who.id}+` : ''}${who.login}@users.noreply.github.com` };
    const what = opts.botId ? `Bot HQ backup of ${field((db.prepare('SELECT name FROM bots WHERE id=?').get(opts.botId) as any)?.name ?? 'a bot')}` : 'Bot HQ backup';
    const commit = await git(userId, ['commit', '-q', '-m', `${what} ${iso(now()).slice(0, 16).replace('T', ' ')} UTC`], dir, { ...author, GIT_COMMITTER_NAME: author.GIT_AUTHOR_NAME, GIT_COMMITTER_EMAIL: author.GIT_AUTHOR_EMAIL });
    if (commit.code !== 0) throw new BackupError(`git commit: ${firstLine(commit)}`);
    const push = await git(userId, ['push', '-q', 'origin', `HEAD:${branch}`], dir);
    if (push.code !== 0) throw new BackupError(`Push to ${full} failed: ${firstLine(push)}`);
    const sha = (await git(userId, ['rev-parse', '--short', 'HEAD'], dir)).stdout.trim() || null;
    const last = { at: now(), status: 'ok' as const, error: null, commit: sha, files: files.size, note };
    if (!opts.botId) setLast(userId, 'ok', last);
    return last;
  } catch (e: any) {
    const error = e instanceof BackupError ? e.message : `Backup failed: ${String(e?.message ?? e).slice(0, 200)}`;
    if (!opts.botId && !(e instanceof BackupError && e.status === 409 && /already running/.test(e.message))) setLast(userId, 'error', { error });
    throw e instanceof BackupError ? e : new BackupError(error);
  } finally {
    running.delete(userId);
  }
}

export async function status(userId: string): Promise<BackupStatus> {
  const cfg = getConfig(userId);
  const who = await account(userId).catch(() => null);
  const r = row(userId);
  return {
    connected: who?.login ?? null,
    device: deviceStatus(`user:${userId}`),
    config: cfg,
    repoUrl: who ? `https://github.com/${who.login}/${cfg.repo}` : null,
    running: running.has(userId),
    nextAt: jobs.get(userId)?.nextRun()?.getTime() ?? null,
    last: r?.last_at ? { at: r.last_at, status: r.last_status, error: r.last_error, commit: r.last_commit, files: r.last_files ?? 0, note: r.last_note } : null,
  };
}

// ---------- the schedule ----------

const jobs = new Map<string, Cron>();

export function reschedule(userId: string) {
  jobs.get(userId)?.stop();
  jobs.delete(userId);
  const r = row(userId);
  const cfg = getConfig(userId);
  const expr = cronFor(cfg);
  if (!expr || !r?.account) return;
  jobs.set(userId, new Cron(expr, { timezone: cfg.timezone, protect: true }, () => {
    runBackup(userId).catch((e) => console.warn(`[backup] ${userId}: ${e?.message ?? e}`));
  }));
}

/** On server start: schedule every person who has backups turned on. */
export function startBackupSchedules() {
  const users = db.prepare("SELECT user_id FROM github_backups WHERE schedule <> 'off' AND account IS NOT NULL").all() as { user_id: string }[];
  for (const u of users) reschedule(u.user_id);
  if (users.length) console.log(`[backup] scheduled ${users.length}`);
}
