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
 * `commit` into SKILLS_PACKS_DIR/<key>, and the server only offers a pack whose checkout is at that commit with an
 * open license at its root. Moving a pack forward is a reviewed change to the JSON (new commit, new reviewed date),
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

/** Source names the library already uses. */
export const RESERVED_KEYS: ReadonlySet<string> = new Set(['zo', 'hermes', 'anthropic']);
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

const OPEN_LICENSE = /\b(apache license|mit license)\b/i;

/** True when the folder has a LICENSE file that is Apache or MIT. */
export function hasOpenLicense(dir: string): boolean {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return false; }
  for (const n of names) {
    if (!/^licen[cs]e(\.(txt|md))?$/i.test(n)) continue;
    let fd: number | null = null;
    try {
      fd = fs.openSync(path.join(dir, n), 'r');
      const buf = Buffer.alloc(2048);
      const len = fs.readSync(fd, buf, 0, buf.length, 0);
      if (OPEN_LICENSE.test(buf.subarray(0, len).toString('utf8'))) return true;
    } catch { /* unreadable (or a folder named LICENSE): not a license */ } finally {
      if (fd !== null) try { fs.closeSync(fd); } catch { /* already gone */ }
    }
  }
  return false;
}

export type PackState = 'ready' | 'missing' | 'wrong-commit' | 'no-license';

/** Whether a pack's checkout is exactly the reviewed commit with an open license. */
export function packState(packsDir: string, p: SkillPack): PackState {
  const dir = packCheckoutDir(packsDir, p);
  const at = checkoutCommit(dir);
  if (!at) return fs.existsSync(dir) ? 'wrong-commit' : 'missing';
  if (at !== p.commit) return 'wrong-commit';
  return hasOpenLicense(dir) ? 'ready' : 'no-license';
}

export interface PackRoot { root: string; label: string; exclude: string[] }

/** The packs the library may offer: synced, at their pinned commit, open-licensed. */
export function readyPackRoots(packsDir: string, packs: SkillPack[]): Record<string, PackRoot> {
  const out: Record<string, PackRoot> = {};
  for (const p of packs) {
    if (packState(packsDir, p) === 'ready') out[p.key] = { root: packSkillsRoot(packsDir, p), label: p.label, exclude: p.exclude };
  }
  return out;
}

type Git = (args: string[], cwd: string) => { ok: boolean; out: string };
const runGit: Git = (args, cwd) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 180_000 });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
};

/**
 * Brings one pack's checkout to its pinned commit: a shallow fetch of exactly that commit, a forced detached
 * checkout, and a clean of anything else in the folder. A folder that exists but is not a git checkout is left alone.
 * The URL is not re-checked here (validatePacks does that), so tests can use a local repo.
 */
export function syncPack(packsDir: string, p: SkillPack, git: Git = runGit): { state: PackState; message: string } {
  const dir = packCheckoutDir(packsDir, p);
  if (fs.existsSync(dir) && !fs.existsSync(path.join(dir, '.git'))) {
    return { state: packState(packsDir, p), message: `${dir} exists and is not a git checkout; move it away first` };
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
    if (!r.ok) return { state: packState(packsDir, p), message: `git ${s.find((x) => !x.startsWith('-'))} failed: ${r.out.slice(0, 400)}` };
  }
  const state = packState(packsDir, p);
  if (state === 'wrong-commit') return { state, message: `checkout is not at ${p.commit}` };
  if (state === 'no-license') return { state, message: `no ${p.license} LICENSE at the repo root: the pack will not be offered` };
  return { state, message: `at ${p.commit.slice(0, 12)}` };
}
