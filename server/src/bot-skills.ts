import { db, now } from './db.js';
import { listLibrarySkills, SkillError, type LibrarySkill } from './skill-library.js';

/**
 * Library skills turned on for one bot (Settings → Skills). The library is what is already on the computer (Zo,
 * Hermes, Anthropic: skill-library.ts); turning a skill on names it in the bot's standing instructions with what it
 * is for, and the bot loads the full text with skill_read when the work calls for it. That works the same whichever
 * agent runs the bot (Hermes, Codex, Claude Code, Pi), because every one of them gets the same instructions and the
 * same skill tools. Skill text is never copied here: only the id, so an updated skill reaches the bot as it is.
 */

db.exec(`CREATE TABLE IF NOT EXISTS bot_library_skills (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  skill_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, skill_id)
)`);

/** The most skills one bot can have on: each adds a line to every turn's instructions. */
export const MAX_ACTIVE_SKILLS = 24;

/** Ids turned on for this bot, oldest first (some may no longer be on the computer). */
export function activeSkillIds(botId: string): string[] {
  return (db.prepare('SELECT skill_id FROM bot_library_skills WHERE bot_id=? ORDER BY created_at, skill_id').all(botId) as { skill_id: string }[]).map((r) => r.skill_id);
}

/** The bot's skills that are on and still on the computer, for its instructions. */
export function activeSkillsFor(botId: string, library: LibrarySkill[] = listLibrarySkills()): LibrarySkill[] {
  const byId = new Map(library.map((s) => [s.id, s]));
  return activeSkillIds(botId).map((id) => byId.get(id)).filter((s): s is LibrarySkill => !!s);
}

/** Turn a library skill on or off for a bot. Only ids that exist in the library can be turned on. */
export function setSkillActive(botId: string, skillId: unknown, on: boolean, library?: LibrarySkill[]): string[] {
  if (typeof skillId !== 'string' || !skillId || skillId.length > 300) throw new SkillError('skill id required', 400);
  if (!on) {
    db.prepare('DELETE FROM bot_library_skills WHERE bot_id=? AND skill_id=?').run(botId, skillId);
    return activeSkillIds(botId);
  }
  if (!(library ?? listLibrarySkills()).some((s) => s.id === skillId)) throw new SkillError('no such skill on this computer', 404);
  const current = activeSkillIds(botId);
  if (current.includes(skillId)) return current;
  if (current.length >= MAX_ACTIVE_SKILLS) throw new SkillError(`Up to ${MAX_ACTIVE_SKILLS} skills can be on for one bot. Turn one off first.`, 409);
  db.prepare('INSERT OR IGNORE INTO bot_library_skills(bot_id, skill_id, created_at) VALUES (?,?,?)').run(botId, skillId, now());
  return activeSkillIds(botId);
}

/** The instructions section naming a bot's skills; empty when none is on. */
export function activeSkillsPrompt(skills: LibrarySkill[]): string {
  if (!skills.length) return '';
  const lines = skills.map((s) => `- ${s.name} (id "${s.id}")${s.description ? `: ${s.description.replace(/\s+/g, ' ').slice(0, 240)}` : ''}`);
  return `\n## Skills turned on for you\nThese library skills are on for you. Before work one of them covers, load it with skill_read and the id shown, then follow it.\n${lines.join('\n')}\n`;
}
