import { addColumn, db, now } from './db.js';
import { newId } from './lib/ids.js';
import { updateProjectSkill } from './projects.js';

/**
 * Version history for the skills a person writes (Skill Studio): a bot's own skills and a project's skills.
 *
 * Every save keeps the previous text as a version, so "what did this skill say before?" has an answer and a
 * bad edit is one click from being undone. Library skills (Zo, Hermes, Anthropic, packs) are read-only folders
 * on the computer: their history is git's, not this table's.
 *
 * A version is only written when the text actually changed, so saving a skill without editing it does not
 * bury the real history in duplicates.
 */

addColumn('skills', 'updated_at', 'INTEGER');

db.exec(`CREATE TABLE IF NOT EXISTS skill_versions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- 'bot' for a bot's own skill, 'project' for a project skill.
  scope TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  name TEXT NOT NULL,
  body TEXT NOT NULL,
  -- What changed ('saved', 'restored from <id>'), for the history list.
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS skill_versions_skill ON skill_versions(scope, skill_id, created_at);`);

export type SkillScope = 'bot' | 'project';

export interface SkillVersion {
  id: string; scope: SkillScope; skillId: string; name: string; body: string; note: string; createdAt: number;
}

const toVersion = (r: any): SkillVersion => ({
  id: r.id, scope: r.scope, skillId: r.skill_id, name: r.name, body: r.body, note: r.note, createdAt: r.created_at,
});

/** Most versions kept per skill; the oldest are dropped past this so a busy skill does not grow without limit. */
export const MAX_VERSIONS = 40;

const normalize = (s: string) => s.replace(/\r\n/g, '\n').trim();

/**
 * Keep the skill's current text as a version. Call after a save, with the text as it is now. Returns the new
 * version, or null when nothing changed since the last one.
 */
export function snapshotSkill(userId: string, scope: SkillScope, skill: { id: string; name: string; body: string }, note = 'saved'): SkillVersion | null {
  const body = normalize(skill.body ?? '');
  if (!body) return null;
  const last = db.prepare('SELECT body FROM skill_versions WHERE scope=? AND skill_id=? ORDER BY created_at DESC LIMIT 1').get(scope, skill.id) as any;
  if (last && normalize(last.body) === body) return null;
  const id = newId('skv');
  db.prepare('INSERT INTO skill_versions(id,user_id,scope,skill_id,name,body,note,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, userId, scope, skill.id, skill.name, body, note, now());
  const extra = (db.prepare('SELECT COUNT(*) n FROM skill_versions WHERE scope=? AND skill_id=?').get(scope, skill.id) as any).n - MAX_VERSIONS;
  if (extra > 0) {
    db.prepare(`DELETE FROM skill_versions WHERE id IN (SELECT id FROM skill_versions WHERE scope=? AND skill_id=? ORDER BY created_at ASC LIMIT ?)`).run(scope, skill.id, extra);
  }
  return toVersion(db.prepare('SELECT * FROM skill_versions WHERE id=?').get(id));
}

export function listSkillVersions(userId: string, scope: SkillScope, skillId: string): SkillVersion[] {
  return (db.prepare('SELECT * FROM skill_versions WHERE user_id=? AND scope=? AND skill_id=? ORDER BY created_at DESC').all(userId, scope, skillId) as any[]).map(toVersion);
}

const ownVersion = (userId: string, versionId: string): any => {
  const r = db.prepare('SELECT * FROM skill_versions WHERE id=? AND user_id=?').get(versionId, userId) as any;
  if (!r) throw new Error('Version not found.');
  return r;
};

/**
 * Put an old version's text back. The current text is kept as a version first, so restoring is itself undoable.
 * Returns the skill's new text.
 */
export function restoreSkillVersion(userId: string, versionId: string): { scope: SkillScope; skillId: string; name: string; body: string } {
  const v = ownVersion(userId, versionId);
  if (v.scope === 'project') {
    const s = updateProjectSkill(userId, v.skill_id, { body: v.body });
    snapshotSkill(userId, 'project', { id: s.id, name: s.name, body: s.body }, `restored ${new Date(v.created_at).toISOString().slice(0, 10)}`);
    return { scope: 'project', skillId: s.id, name: s.name, body: s.body };
  }
  const s = db.prepare('SELECT s.* FROM skills s JOIN bots b ON b.id=s.bot_id WHERE s.id=? AND b.user_id=?').get(v.skill_id, userId) as any;
  if (!s) throw new Error('That skill is gone.');
  db.prepare('UPDATE skills SET body=?, updated_at=? WHERE id=?').run(v.body, now(), s.id);
  snapshotSkill(userId, 'bot', { id: s.id, name: s.name, body: v.body }, `restored ${new Date(v.created_at).toISOString().slice(0, 10)}`);
  return { scope: 'bot', skillId: s.id, name: s.name, body: v.body };
}

/** How many versions a skill has, for a list without fetching every body. */
export function versionCounts(userId: string, scope: SkillScope, skillIds: string[]): Record<string, number> {
  if (!skillIds.length) return {};
  const rows = db.prepare(`SELECT skill_id, COUNT(*) n FROM skill_versions WHERE user_id=? AND scope=? AND skill_id IN (${skillIds.map(() => '?').join(',')}) GROUP BY skill_id`)
    .all(userId, scope, ...skillIds) as { skill_id: string; n: number }[];
  return Object.fromEntries(rows.map((r) => [r.skill_id, r.n]));
}
