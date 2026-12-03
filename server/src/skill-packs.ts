import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Skill packs: outside collections of skills (a GitHub repo of SKILL.md folders) that the skill library offers
 * next to Zo's, Hermes's and Anthropic's. The list is server/skill-packs.json, checked in, one entry per pack:
 *
 *   key       the source name in skill ids (`<key>:<path>`), lowercase, not zo/hermes/anthropic
 *   label     what Settings → Skills calls the source
 *   repo      https git URL
 *   commit    the full 40-character commit that was read; nothing else is ever checked out
 *   path      where the skill folders sit in the repo ("skills"), or "." when the whole repo is one skill
 *   exclude   folder paths under `path` to leave out (unfinished or meta skills), optional
 *   license   MIT or Apache-2.0: the repo's root LICENSE file must say so, or the pack is not offered
 *   reviewed  the date someone read every SKILL.md at that commit (YYYY-MM-DD)
 *
 * Skill text becomes agent instructions, so a pack is pinned: scripts/sync-skill-packs.ts fetches exactly
 * `commit` into SKILLS_PACKS_DIR/<key>, and the server only offers a pack whose checkout is at that commit, unchanged
 * (clean git status), contained (no symlink out) and has the declared license at its root. Moving a pack forward is a reviewed change to the JSON (new commit, new reviewed date),
 * then a sync. See docs/SKILL-PACKS.md.
 *
 * This module reads no environment and imports nothing of the server's, so the sync script can use it alone.
 */

export interface SkillPack {
  key: string;
  label: string;
  repo: string;
  commit: string;
  path: string;
  exclude: string[];
  license: 'MIT' | 'Apache-2.0';
  reviewed: string;
  notes?: string;
}

export const PACKS_FILE = fileURLToPath(new URL('../skill-packs.json', import.meta.url));

/** Source names the library already uses, and 'all' (the "All sources" filter in Settings → Skills). */
export const RESERVED_KEYS: ReadonlySet<string> = new Set(['zo', 'hermes', 'anthropic', 'all']);
const KEY = /^[a-z][a-z0-9-]{1,23}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const REL = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/**
 * Trading, exchange and betting kits act with money. None goes in without the owner saying so first: lifting this is a
 * deliberate code change, not a JSON edit.
 */
const MONEY_KIT = /bithumb|bitget|binance|bybit|okx|coinbase|kraken|polymarket|kalshi|prediction[-_ ]?market|trading|exchange|crypto|forex|betting/i;

export class SkillPackError extends Error {}

/** Checks the pack list and fills in defaults. Throws SkillPackError naming every problem. */
export function validatePacks(raw: unknown): SkillPack[] {
  const list = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { packs?: unknown }).packs : raw;
  if (!Array.isArray(list)) throw new SkillPackError('skill packs: expected {"packs": [...]}');
  const problems: string[] = [];
  const seen = new Set<string>();
  const out: SkillPack[] = [];
  list.forEach((p: any, i) => {
    const at = `pack ${i + 1}${typeof p?.key === 'string' ? ` (${p.key})` : ''}`;
    const bad = (m: string) => problems.push(`${at}: ${m}`);
    if (!p || typeof p !== 'object') return bad('not an object');
    const before = problems.length;
    if (typeof p.key !== 'string' || !KEY.test(p.key)) bad('key must be 2-24 lowercase letters, digits or dashes, starting with a letter');
    else if (RESERVED_KEYS.has(p.key)) bad(`key "${p.key}" is a built-in source`);
    else if (seen.has(p.key)) bad(`key "${p.key}" is used twice`);
    if (typeof p.label !== 'string' || !p.label.trim() || p.label.length > 40) bad('label must be 1-40 characters');
    if (typeof p.repo !== 'string' || !/^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._\/-]+$/.test(p.repo) || p.repo.includes('..')) bad('repo must be an https git URL without credentials');
    if (typeof p.commit !== 'string' || !COMMIT.test(p.commit)) bad('commit must be a full 40-character commit hash (not a branch or tag)');
    const rel = p.path ?? 'skills';
    if (typeof rel !== 'string' || (rel !== '.' && (!REL.test(rel) || rel.split('/').includes('..')))) bad('path must be "." or a plain folder path inside the repo');
    const exclude = p.exclude ?? [];
    if (!Array.isArray(exclude) || exclude.some((x: unknown) => typeof x !== 'string' || !REL.test(x) || x.split('/').includes('..'))) bad('exclude must be a list of plain folder paths');
    else if (rel === '.' && exclude.length) bad('exclude does not apply to a one-skill pack (path ".")');
    if (p.license !== 'MIT' && p.license !== 'Apache-2.0') bad('license must be "MIT" or "Apache-2.0"');
    if (typeof p.reviewed !== 'string' || !DATE.test(p.reviewed)) bad('reviewed must be the date the skills were read, YYYY-MM-DD');
    if ([p.key, p.label, p.repo].some((v) => typeof v === 'string' && MONEY_KIT.test(v))) bad('trading, exchange and betting kits need the owner\'s go-ahead first (see docs/SKILL-PACKS.md)');
    if (problems.length > before) return;
    seen.add(p.key);
    out.push({
      key: p.key, label: p.label.trim(), repo: p.repo, commit: p.commit, path: rel, exclude: [...exclude],
      license: p.license, reviewed: p.reviewed, ...(typeof p.notes === 'string' ? { notes: p.notes } : {}),
    });
  });
  if (problems.length) throw new SkillPackError(`skill packs:\n  ${problems.join('\n  ')}`);
  return out;
}

/** The checked-in pack list. A missing file is no packs; a broken one is no packs and a warning, never a crash. */
export function loadSkillPacks(file = PACKS_FILE): SkillPack[] {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  try { return validatePacks(JSON.parse(text)); } catch (e) {
    console.warn('[skill-packs] ignoring the pack list:', (e as Error)?.message ?? e);
    return [];
  }
}

/** Where a pack's git checkout goes. A one-skill repo is nested one level so its folder is the skill. */
export const packCheckoutDir = (packsDir: string, p: SkillPack) => (p.path === '.' ? path.join(packsDir, p.key, p.key) : path.join(packsDir, p.key));
/** The folder the library walks for a pack's skills. */
export const packSkillsRoot = (packsDir: string, p: SkillPack) => (p.path === '.' ? path.join(packsDir, p.key) : path.join(packsDir, p.key, p.path));

/** The commit a checkout is on, read from .git/HEAD; only a detached checkout (a bare hash) counts. */
export function checkoutCommit(dir: string): string | null {
  try {
    const head = fs.readFileSync(path.join(dir, '.git', 'HEAD'), 'utf8').trim();
    return COMMIT.test(head) ? head : null;
  } catch { return null; }
}

const LICENSE_TEXT: Record<SkillPack['license'] | 'open', RegExp> = {
  MIT: /\bmit license\b/i,
  'Apache-2.0': /\bapache license\b/i,
  open: /\b(apache license|mit license)\b/i,
};

/** True when the folder has a LICENSE file of that kind ('open': Apache or MIT). */
export function hasLicense(dir: string, kind: SkillPack['license'] | 'open'): boolean {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return false; }
  for (const n of names) {
    if (!/^licen[cs]e(\.(txt|md))?$/i.test(n)) continue;
    let fd: number | null = null;
    try {
      fd = fs.openSync(path.join(dir, n), 'r');
      const buf = Buffer.alloc(2048);
      const len = fs.readSync(fd, buf, 0, buf.length, 0);
      if (LICENSE_TEXT[kind].test(buf.subarray(0, len).toString('utf8'))) return true;
    } catch { /* unreadable (or a folder named LICENSE): not a license */ } finally {
      if (fd !== null) try { fs.closeSync(fd); } catch { /* already gone */ }
    }
  }
  return false;
}

/** True when the folder has a LICENSE file that is Apache or MIT. */
export const hasOpenLicense = (dir: string) => hasLicense(dir, 'open');

type Git = (args: string[], cwd: string) => { ok: boolean; out: string };
const runGit: Git = (args, cwd) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 180_000 });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? ` ${r.error.message}` : ''}`.trim() };
};

/**
 * - wrong-commit: not at the pinned commit (or not a detached checkout)
 * - changed: files edited, added or left over in the checkout (git status is not empty, ignored files included)
 * - unsafe: the skills folder leads outside the checkout (a symlink), or a one-skill pack's folder holds anything else
 * - no-license: the repo root has no LICENSE of the kind the list declares
 */
export type PackState = 'ready' | 'missing' | 'wrong-commit' | 'changed' | 'unsafe' | 'no-license';

const realOrNull = (p: string) => { try { return fs.realpathSync(p); } catch { return null; } };

/** Whether a pack's checkout is exactly the reviewed commit, unchanged, contained, and licensed as declared. */
export function packState(packsDir: string, p: SkillPack, git: Git = runGit): PackState {
  const dir = packCheckoutDir(packsDir, p);
  const at = checkoutCommit(dir);
  if (!at) return fs.existsSync(dir) ? 'wrong-commit' : 'missing';
  if (at !== p.commit) return 'wrong-commit';
  const dirReal = realOrNull(dir);
  const rootReal = realOrNull(packSkillsRoot(packsDir, p));
  if (!dirReal || !rootReal) return 'unsafe';
  if (p.path === '.') {
    // The walk starts one level up, so that folder must hold the checkout and nothing else.
    if (rootReal !== path.dirname(dirReal)) return 'unsafe';
    let names: string[] = [];
    try { names = fs.readdirSync(rootReal).filter((n) => !n.startsWith('.')); } catch { return 'unsafe'; }
    if (names.length !== 1 || names[0] !== p.key) return 'unsafe';
  } else if (!rootReal.startsWith(dirReal + path.sep)) return 'unsafe';
  const status = git(['status', '--porcelain', '--ignored', '--untracked-files=all'], dir);
  if (!status.ok || status.out) return 'changed';
  return hasLicense(dir, p.license) ? 'ready' : 'no-license';
}

export interface PackRoot { root: string; label: string; exclude: string[] }

/** The packs the library may offer: those whose state is ready. */
export function readyPackRoots(packsDir: string, packs: SkillPack[], git: Git = runGit): Record<string, PackRoot> {
  const out: Record<string, PackRoot> = {};
  for (const p of packs) {
    if (packState(packsDir, p, git) === 'ready') out[p.key] = { root: packSkillsRoot(packsDir, p), label: p.label, exclude: p.exclude };
  }
  return out;
}

/** A SKILL.md bigger than this is not offered (the library's limit). */
export const MAX_SKILL_FILE = 256 * 1024;
/** One folder name in a skill id (the library's rule). */
export const SKILL_SEGMENT = '[A-Za-z0-9][A-Za-z0-9._-]*';
const SEGMENT_ONLY = new RegExp(`^${SKILL_SEGMENT}$`);

/** How many skills the library would offer from a ready pack: same depth, size, name and exclude rules as its walk. */
export function countPackSkills(packsDir: string, p: SkillPack): number {
  const visit = (at: string, rel: string, depth: number): number => {
    if (rel && p.exclude.some((x) => rel === x || rel.startsWith(`${x}/`))) return 0;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(at, { withFileTypes: true }); } catch { return 0; }
    if (depth > 0 && entries.some((e) => e.isFile() && e.name === 'SKILL.md')) {
      try { return fs.statSync(path.join(at, 'SKILL.md')).size <= MAX_SKILL_FILE ? 1 : 0; } catch { return 0; }
    }
    if (depth >= 4) return 0;
    return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules' && SEGMENT_ONLY.test(e.name))
      .reduce((n, e) => n + visit(path.join(at, e.name), rel ? `${rel}/${e.name}` : e.name, depth + 1), 0);
  };
  return visit(packSkillsRoot(packsDir, p), '', 0);
}

const STATE_MESSAGE: Record<Exclude<PackState, 'ready'>, (p: SkillPack) => string> = {
  missing: () => 'not synced',
  'wrong-commit': (p) => `checkout is not at ${p.commit}`,
  changed: () => 'the checkout has changed or extra files',
  unsafe: () => 'the skills folder leads outside the checkout, or the pack folder holds something else',
  'no-license': (p) => `no ${p.license} LICENSE at the repo root: the pack will not be offered`,
};

/**
 * Brings one pack's checkout to its pinned commit: a shallow fetch of exactly that commit, a forced detached
 * checkout, and a clean of untracked files inside the checkout. A pack folder is never deleted: one that exists but
 * is not a git checkout (or is in the other layout) is left alone with a message.
 * The URL is not re-checked here (validatePacks does that), so tests can use a local repo.
 */
export function syncPack(packsDir: string, p: SkillPack, git: Git = runGit): { state: PackState; message: string } {
  const dir = packCheckoutDir(packsDir, p);
  const packFolder = path.join(packsDir, p.key);
  if (p.path === '.' && fs.existsSync(path.join(packFolder, '.git'))) {
    return { state: packState(packsDir, p, git), message: `${packFolder} is a checkout in the old layout (path was not "."); move it away first` };
  }
  if (fs.existsSync(dir) && !fs.existsSync(path.join(dir, '.git'))) {
    return { state: packState(packsDir, p, git), message: `${dir} exists and is not a git checkout; move it away first` };
  }
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    const init = git(['init', '-q'], dir);
    if (!init.ok) return { state: 'missing', message: `git init failed: ${init.out}` };
  }
  const steps: string[][] = [
    ['fetch', '-q', '--depth', '1', '--no-tags', p.repo, p.commit],
    ['-c', 'advice.detachedHead=false', 'checkout', '-q', '--force', '--detach', 'FETCH_HEAD'],
    ['clean', '-ffdxq'],
  ];
  for (const s of steps) {
    const r = git(s, dir);
    if (!r.ok) return { state: packState(packsDir, p, git), message: `git ${s.find((x) => !x.startsWith('-'))} failed: ${r.out.slice(0, 400) || 'no output'}` };
  }
  const state = packState(packsDir, p, git);
  return { state, message: state === 'ready' ? `at ${p.commit.slice(0, 12)}` : STATE_MESSAGE[state](p) };
}
