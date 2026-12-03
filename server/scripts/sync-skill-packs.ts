/**
 * Fetches the skill packs in server/skill-packs.json into SKILLS_PACKS_DIR, each at exactly its pinned commit.
 *
 *   cd server && npx tsx scripts/sync-skill-packs.ts            sync every pack
 *   npx tsx scripts/sync-skill-packs.ts --only superpowers      one pack
 *   npx tsx scripts/sync-skill-packs.ts --check                 no network: say which packs are ready
 *   npx tsx scripts/sync-skill-packs.ts --latest                no changes: each pack's upstream head and a compare
 *                                                               link, for reviewing an update before pinning it
 *   --dir <folder>                                              instead of SKILLS_PACKS_DIR / the profile default
 *
 * It never follows a branch: moving a pack forward means reading the new skills, then changing its commit and
 * reviewed date in skill-packs.json (a PR), then running this again. See docs/SKILL-PACKS.md.
 * Bot HQ notices within 30 seconds; no restart is needed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { profile } from '../src/profile.js';
import { type SkillPack, packCheckoutDir, packSkillsRoot, packState, PACKS_FILE, syncPack, validatePacks } from '../src/skill-packs.js';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

// Fail loudly on a broken list (the server would just ignore it).
let packs = validatePacks(JSON.parse(fs.readFileSync(PACKS_FILE, 'utf8')));
const only = value('--only');
if (only) {
  packs = packs.filter((p) => p.key === only);
  if (!packs.length) { console.error(`No pack "${only}" in ${PACKS_FILE}`); process.exit(2); }
}
const dir = path.resolve(value('--dir') ?? process.env.SKILLS_PACKS_DIR ?? profile.paths.skillsPacks);

/** The skills the library will offer from a pack: SKILL.md folders up to four deep, minus `exclude`. */
const countSkills = (p: SkillPack): string => {
  const top = packSkillsRoot(dir, p);
  const visit = (at: string, rel: string, depth: number): number => {
    if (rel && p.exclude.some((x) => rel === x || rel.startsWith(`${x}/`))) return 0;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(at, { withFileTypes: true }); } catch { return 0; }
    if (depth > 0 && entries.some((e) => e.isFile() && e.name === 'SKILL.md')) return 1;
    if (depth >= 4) return 0;
    return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
      .reduce((n, e) => n + visit(path.join(at, e.name), rel ? `${rel}/${e.name}` : e.name, depth + 1), 0);
  };
  const n = visit(top, '', 0);
  return `${n} skill${n === 1 ? '' : 's'}`;
};

if (flag('--latest')) {
  for (const p of packs) {
    const r = spawnSync('git', ['ls-remote', p.repo, 'HEAD'], { encoding: 'utf8', timeout: 60_000 });
    const head = r.status === 0 ? r.stdout.split(/\s/)[0] : '';
    if (!head) { console.log(`${p.key}: could not read ${p.repo}`); continue; }
    const gh = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(\.git)?$/.exec(p.repo);
    const compare = gh ? `  review: https://github.com/${gh[1]}/compare/${p.commit.slice(0, 12)}...${head.slice(0, 12)}` : '';
    console.log(head === p.commit ? `${p.key}: up to date (${head.slice(0, 12)})` : `${p.key}: pinned ${p.commit.slice(0, 12)}, upstream ${head.slice(0, 12)}${compare ? `\n${compare}` : ''}`);
  }
  process.exit(0);
}

console.log(`Skill packs folder: ${dir}`);
let failed = 0;
for (const p of packs) {
  if (flag('--check')) {
    const state = packState(dir, p);
    if (state !== 'ready') failed++;
    console.log(`${p.key}: ${state}${state === 'ready' ? ` (${countSkills(p)})` : ''}`);
    continue;
  }
  fs.mkdirSync(dir, { recursive: true });
  const r = syncPack(dir, p);
  if (r.state !== 'ready') failed++;
  console.log(`${p.key}: ${r.state === 'ready' ? `ready, ${countSkills(p)}, ${r.message}` : `${r.state}: ${r.message}`}`);
}

// Folders of packs no longer in the list are not offered; say so, but delete nothing.
if (!only && fs.existsSync(dir)) {
  const known = new Set(packs.map((p) => path.relative(dir, packCheckoutDir(dir, p)).split(path.sep)[0]));
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() && !e.name.startsWith('.') && !known.has(e.name)) console.log(`${e.name}: not in the pack list, so not offered (remove ${path.join(dir, e.name)} if it is no longer wanted)`);
  }
}
process.exit(failed ? 1 : 0);
