import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'skillpacks-db-')), 'test.db');
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.SESSION_SECRET = 'test-secret';
process.env.ORGO_API_KEY = 'test';

const P = await import('../src/skill-packs.js');
const L = await import('../src/skill-library.js');
const { skillIdFor } = await import('../src/mcp.js');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'skillpacks-'));
const write = (p: string, text: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const C1 = 'a'.repeat(40);
const C2 = 'b'.repeat(40);
const MIT = 'MIT License\n\nCopyright (c) someone\n';
const pack = (over: Record<string, unknown> = {}) => ({
  key: 'superpowers', label: 'Superpowers', repo: 'https://github.com/obra/superpowers', commit: C1, path: 'skills', license: 'MIT', reviewed: '2026-12-02', ...over,
});
const problems = (raw: unknown) => { try { P.validatePacks(raw); return ''; } catch (e) { return (e as Error).message; } };

test('a good pack list passes and gets defaults', () => {
  const [p] = P.validatePacks({ packs: [{ ...pack(), path: undefined }] });
  assert.equal(p.path, 'skills', 'path defaults to skills');
  assert.deepEqual(p.exclude, []);
});

test('the list refuses unpinned, unsafe or clashing packs', () => {
  assert.match(problems({ packs: [pack({ commit: 'main' })] }), /full 40-character commit/, 'a branch is not a pin');
  assert.match(problems({ packs: [pack({ commit: 'abc123' })] }), /full 40-character commit/, 'a short hash is not a pin');
  assert.match(problems({ packs: [pack({ key: 'anthropic' })] }), /built-in source/);
  assert.match(problems({ packs: [pack({ key: 'Bad Key' })] }), /key must be/);
  assert.match(problems({ packs: [pack(), pack()] }), /used twice/);
  assert.match(problems({ packs: [pack({ repo: 'git@github.com:obra/superpowers.git' })] }), /https git URL/);
  assert.match(problems({ packs: [pack({ repo: 'https://user:token@github.com/obra/x' })] }), /https git URL/, 'no credentials in the URL');
  assert.match(problems({ packs: [pack({ path: '../outside' })] }), /path must be/);
  assert.match(problems({ packs: [pack({ exclude: ['../x'] })] }), /exclude/);
  assert.match(problems({ packs: [pack({ license: 'GPL-3.0' })] }), /license/);
  assert.match(problems({ packs: [pack({ reviewed: undefined })] }), /reviewed/, 'someone has to have read it');
  assert.match(problems({ packs: 'nope' }), /expected/);
});

test('trading, exchange and betting kits are refused until the owner says so', () => {
  for (const repo of ['https://github.com/x/bithumb-skills', 'https://github.com/x/bitget-agent', 'https://github.com/x/polymarket-kit', 'https://github.com/x/prediction-market-skills']) {
    assert.match(problems({ packs: [pack({ key: 'kit', repo })] }), /owner's go-ahead/, repo);
  }
  assert.match(problems({ packs: [pack({ key: 'trading' })] }), /owner's go-ahead/);
  assert.equal(problems({ packs: [pack({ repo: 'https://github.com/GustheTrader/skills' })] }), '', "the owner's own GitHub name is not a trading kit");
});

test('the checked-in pack list is valid, pinned and has no trading kit', () => {
  const raw = JSON.parse(fs.readFileSync(P.PACKS_FILE, 'utf8'));
  const packs = P.validatePacks(raw);
  assert.ok(packs.length >= 1);
  assert.equal(P.loadSkillPacks().length, packs.length, 'the server reads the same list');
  for (const p of packs) assert.match(p.commit, /^[0-9a-f]{40}$/, p.key);
});

test('a broken list is no packs for the server, not a crash', () => {
  const f = path.join(base, 'broken.json');
  write(f, '{"packs": [{"key": "x"}]}');
  assert.deepEqual(P.loadSkillPacks(f), []);
  assert.deepEqual(P.loadSkillPacks(path.join(base, 'absent.json')), []);
});

/** A pack folder as the sync script leaves it: a detached checkout at `commit`. */
function fakeCheckout(dir: string, commit: string, license = MIT) {
  write(path.join(dir, '.git', 'HEAD'), `${commit}\n`);
  if (license) write(path.join(dir, 'LICENSE'), license);
}

const packsDir = path.join(base, 'packs');
const listed = P.validatePacks({ packs: [
  pack({ exclude: ['using-superpowers'] }),
  pack({ key: 'humanizer', label: 'Humanizer', repo: 'https://github.com/blader/humanizer', path: '.' }),
  pack({ key: 'stale', label: 'Stale', repo: 'https://github.com/x/stale' }),
  pack({ key: 'nolicense', label: 'No license', repo: 'https://github.com/x/nolicense' }),
  pack({ key: 'notsynced', label: 'Not synced', repo: 'https://github.com/x/notsynced' }),
] });
const sp = path.join(packsDir, 'superpowers');
fakeCheckout(sp, C1);
write(path.join(sp, 'skills/systematic-debugging/SKILL.md'), '---\nname: systematic-debugging\ndescription: Debug by hypothesis.\n---\nReproduce first.\n');
write(path.join(sp, 'skills/using-superpowers/SKILL.md'), '---\nname: using-superpowers\n---\nPlugin meta.\n');
write(path.join(sp, 'README.md'), 'not in skills/');
const hz = path.join(packsDir, 'humanizer', 'humanizer');
fakeCheckout(hz, C1);
write(path.join(hz, 'SKILL.md'), '---\nname: humanizer\ndescription: Make text read as human.\n---\nRewrite it.\n');
fakeCheckout(path.join(packsDir, 'stale'), C2); // someone pulled: not the reviewed commit
write(path.join(packsDir, 'stale/skills/new-thing/SKILL.md'), '---\nname: new-thing\n---\nUnreviewed.\n');
fakeCheckout(path.join(packsDir, 'nolicense'), C1, '');
write(path.join(packsDir, 'nolicense/skills/x/SKILL.md'), '---\nname: x\n---\nx\n');

test('only packs at their pinned commit with an open license are offered', () => {
  assert.equal(P.packState(packsDir, listed[0]), 'ready');
  assert.equal(P.packState(packsDir, listed[2]), 'wrong-commit');
  assert.equal(P.packState(packsDir, listed[3]), 'no-license');
  assert.equal(P.packState(packsDir, listed[4]), 'missing');
  assert.deepEqual(Object.keys(P.readyPackRoots(packsDir, listed)).sort(), ['humanizer', 'superpowers']);
});

const zo = path.join(base, 'zo');
write(path.join(zo, 'ab-test-setup/SKILL.md'), '---\nname: ab-test-setup\n---\nx\n');
const roots = () => ({ zo, hermes: path.join(base, 'hermes'), packs: P.readyPackRoots(packsDir, listed) });

test('pack skills are listed as their own sources, after the built-in ones, with the pack label', () => {
  const skills = L.scanSkills(roots());
  const ids = skills.map((s) => s.id);
  assert.deepEqual(ids, ['zo:ab-test-setup', 'humanizer:humanizer', 'superpowers:systematic-debugging']);
  const sd = skills.find((s) => s.id === 'superpowers:systematic-debugging')!;
  assert.equal(sd.source, 'superpowers');
  assert.equal(sd.sourceLabel, 'Superpowers');
  assert.equal(sd.description, 'Debug by hypothesis.');
  assert.equal(skills[0].sourceLabel, 'Zo', 'built-in sources carry a label too');
  assert.ok(!ids.some((id) => id.includes('using-superpowers')), 'an excluded skill is not listed');
  assert.ok(!ids.some((id) => id.startsWith('stale:') || id.startsWith('nolicense:')));
});

test('pack skills read by id; excluded, unready and unknown ones do not', () => {
  assert.equal(L.readLibrarySkill('superpowers:systematic-debugging', roots()).body, 'Reproduce first.');
  assert.equal(L.readLibrarySkill('humanizer:humanizer', roots()).body, 'Rewrite it.');
  assert.ok(L.skillFiles('humanizer:humanizer', roots()).files.some((f) => f.endsWith('LICENSE')));
  for (const id of ['superpowers:using-superpowers', 'stale:new-thing', 'nolicense:x', 'nosuchpack:x', 'constructor:x']) {
    assert.throws(() => L.readLibrarySkill(id, roots()), (e: unknown) => e instanceof L.SkillError, id);
  }
  assert.throws(() => L.readLibrarySkill('superpowers:../../stale/skills/new-thing', roots()), (e: unknown) => e instanceof L.SkillError);
});

test('skill:// resources work for pack sources', () => {
  assert.equal(skillIdFor('skill://superpowers/systematic-debugging'), 'superpowers:systematic-debugging');
  assert.equal(skillIdFor('skill://Bad/x'), null);
});

const git = (args: string[], cwd: string) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

test('syncPack fetches exactly the pinned commit, and moves back to it after a pull', () => {
  // A local repo stands in for GitHub: two commits, the pack pinned to the first.
  const upstream = path.join(base, 'upstream');
  fs.mkdirSync(upstream, { recursive: true });
  git(['init', '-q', '-b', 'main'], upstream);
  git(['config', 'user.email', 't@example.com'], upstream);
  git(['config', 'user.name', 't'], upstream);
  git(['config', 'uploadpack.allowAnySHA1InWant', 'true'], upstream);
  write(path.join(upstream, 'LICENSE'), MIT);
  write(path.join(upstream, 'skills/brainstorming/SKILL.md'), '---\nname: brainstorming\n---\nReviewed text.\n');
  git(['add', '.'], upstream);
  git(['commit', '-qm', 'one'], upstream);
  const pinned = git(['rev-parse', 'HEAD'], upstream);
  write(path.join(upstream, 'skills/brainstorming/SKILL.md'), '---\nname: brainstorming\n---\nUNREVIEWED new text.\n');
  git(['commit', '-qam', 'two'], upstream);

  const dir = path.join(base, 'synced');
  const p = { ...listed[0], key: 'local', repo: pathToFileURL(upstream).href, commit: pinned, exclude: [] };
  const r = P.syncPack(dir, p);
  assert.equal(r.state, 'ready', r.message);
  const checkout = P.packCheckoutDir(dir, p);
  assert.equal(P.checkoutCommit(checkout), pinned);
  assert.match(fs.readFileSync(path.join(checkout, 'skills/brainstorming/SKILL.md'), 'utf8'), /Reviewed text/, 'not the newer upstream text');

  // Someone moves it forward by hand and leaves a stray file: the pack stops being offered until synced back.
  git(['fetch', '-q', pathToFileURL(upstream).href, 'main'], checkout);
  git(['-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', 'FETCH_HEAD'], checkout);
  write(path.join(checkout, 'skills/stray/SKILL.md'), 'stray');
  assert.equal(P.packState(dir, p), 'wrong-commit');
  assert.equal(P.syncPack(dir, p).state, 'ready');
  assert.match(fs.readFileSync(path.join(checkout, 'skills/brainstorming/SKILL.md'), 'utf8'), /Reviewed text/);
  assert.ok(!fs.existsSync(path.join(checkout, 'skills/stray')), 'stray files are cleaned');
});

test('syncPack leaves a folder that is not a git checkout alone', () => {
  const dir = path.join(base, 'occupied');
  write(path.join(dir, 'superpowers', 'mine.txt'), 'keep me');
  const r = P.syncPack(dir, listed[0]);
  assert.notEqual(r.state, 'ready');
  assert.match(r.message, /not a git checkout/);
  assert.equal(fs.readFileSync(path.join(dir, 'superpowers', 'mine.txt'), 'utf8'), 'keep me');
});
