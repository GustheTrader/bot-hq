/**
 * Library skills turned on per bot (bot-skills.ts): only real library ids can be turned on, a bot has a cap, the
 * prompt names each skill with its id so any agent can skill_read it, and a skill that left the computer drops out
 * of the prompt without breaking it.
 *
 * Run: npm test -w server   (tsx --test test/*.test.ts)
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-skills-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test';
process.env.COMPUTER_PROVIDER = 'local';
after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows */ } });

const { db, now } = await import('../src/db.js');
const S = await import('../src/bot-skills.js');
const { SkillError } = await import('../src/skill-library.js');
type Lib = Parameters<typeof S.activeSkillsFor>[1];

db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_1', 'a@example.com', 'A', now());
db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('bot_1', 'usr_1', 'One', now(), now());
db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('bot_2', 'usr_1', 'Two', now(), now());

const lib: Lib = [
  { id: 'anthropic:pdf', source: 'anthropic', name: 'PDF', description: 'Read, fill and make PDF files.', category: '' },
  { id: 'hermes:research/arxiv', source: 'hermes', name: 'arXiv search', description: 'Find papers.\nOn arXiv.', category: 'research' },
  { id: 'zo:web-scraper', source: 'zo', name: 'Web scraper', description: '', category: '' },
];

test('turning skills on and off, per bot, ids with a slash included', () => {
  assert.deepEqual(S.setSkillActive('bot_1', 'anthropic:pdf', true, lib), ['anthropic:pdf']);
  assert.deepEqual(S.setSkillActive('bot_1', 'hermes:research/arxiv', true, lib), ['anthropic:pdf', 'hermes:research/arxiv']);
  assert.deepEqual(S.setSkillActive('bot_1', 'anthropic:pdf', true, lib), ['anthropic:pdf', 'hermes:research/arxiv'], 'turning one on twice keeps one');
  assert.deepEqual(S.activeSkillIds('bot_2'), [], 'another bot is untouched');
  assert.deepEqual(S.setSkillActive('bot_1', 'anthropic:pdf', false, lib), ['hermes:research/arxiv']);
});

test('only skills on the computer can be turned on; a bad id is refused', () => {
  assert.throws(() => S.setSkillActive('bot_2', 'anthropic:nope', true, lib), (e: any) => e instanceof SkillError && e.status === 404);
  assert.throws(() => S.setSkillActive('bot_2', '', true, lib), (e: any) => e instanceof SkillError && e.status === 400);
  assert.throws(() => S.setSkillActive('bot_2', ['zo:web-scraper'], true, lib), (e: any) => e instanceof SkillError && e.status === 400, 'a non-string id is refused, not turned into a string');
  assert.deepEqual(S.setSkillActive('bot_2', 'anthropic:nope', false, lib), [], 'turning off an unknown id is harmless');
});

test('a bot has a cap', () => {
  const many: Lib = Array.from({ length: S.MAX_ACTIVE_SKILLS + 1 }, (_, i) => ({ id: `zo:s${i}`, source: 'zo' as const, name: `S${i}`, description: '', category: '' }));
  for (let i = 0; i < S.MAX_ACTIVE_SKILLS; i++) S.setSkillActive('bot_2', `zo:s${i}`, true, many);
  assert.throws(() => S.setSkillActive('bot_2', `zo:s${S.MAX_ACTIVE_SKILLS}`, true, many), (e: any) => e instanceof SkillError && e.status === 409);
  for (let i = 0; i < S.MAX_ACTIVE_SKILLS; i++) S.setSkillActive('bot_2', `zo:s${i}`, false, many);
});

test('the prompt names each skill with its id and what it is for; a vanished skill drops out', () => {
  S.setSkillActive('bot_1', 'zo:web-scraper', true, lib);
  const shrunk = lib.filter((s) => s.id !== 'zo:web-scraper');
  const on = S.activeSkillsFor('bot_1', shrunk);
  assert.deepEqual(on.map((s) => s.id), ['hermes:research/arxiv']);
  const text = S.activeSkillsPrompt(on);
  assert.match(text, /## Skills turned on for you/);
  assert.match(text, /skill_read/);
  assert.match(text, /- arXiv search \(id "hermes:research\/arxiv"\): Find papers\. On arXiv\./, 'one line, whitespace folded');
  assert.equal(S.activeSkillsPrompt([]), '');
  assert.deepEqual(S.activeSkillIds('bot_1'), ['hermes:research/arxiv', 'zo:web-scraper'], 'the setting stays, so it comes back if the skill does');
});

test('deleting a bot removes its skill settings', () => {
  db.pragma('foreign_keys = ON');
  db.prepare('DELETE FROM bots WHERE id=?').run('bot_1');
  assert.equal((db.prepare("SELECT COUNT(*) n FROM bot_library_skills WHERE bot_id='bot_1'").get() as any).n, 0);
});
