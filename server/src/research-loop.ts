import { db } from './db.js';
import { banksForBot, retainDurably } from './memory-banks.js';
import { saveToLibrary } from './library-files.js';
import { onPromote, type PromoteInfo } from './research-rsi.js';

/**
 * Research Lab, level 5: closing the loop.
 *  - A finished research run is remembered by the bot that ran it (its own memory bank): the question, the answer
 *    section and where the report is, so later work can build on it instead of researching it again.
 *  - A profile a person promotes becomes a skill file in the bot's Library (skills/) and a memory, so the
 *    bot knows how it now writes research and why it changed.
 * Saves go through retainDurably, so a memory store that is briefly down does not lose them.
 */

/** The bot a promotion belongs to: the one that started the experiment, else the account's main bot. */
function botFor(userId: string, botId: string | null): { id: string; user_id: string } | null {
  if (botId) {
    const b = db.prepare('SELECT id, user_id FROM bots WHERE id=? AND user_id=?').get(botId, userId) as any;
    if (b) return b;
  }
  return (db.prepare("SELECT id, user_id FROM bots WHERE user_id=? AND COALESCE(kind,'agent')<>'team' ORDER BY is_primary DESC, created_at LIMIT 1").get(userId) as any) ?? null;
}

const ownBank = (userId: string, botId: string) => banksForBot(userId, botId).find((b) => b.layer === 'me' && b.writable) ?? null;

/** The "## Answer" section of a report, short. */
export function answerOf(report: string, max = 1200): string {
  const m = /##\s*Answer\s*\n([\s\S]*?)(?=\n##\s|$)/i.exec(report);
  return (m?.[1] ?? report).trim().replace(/\n{3,}/g, '\n\n').slice(0, max);
}

/** Remember a finished run in the bot's own bank. Never throws: memory is a bonus, the report is already saved. */
export async function rememberRun(run: { id: string; user_id: string; bot_id: string; question: string }, report: string, path: string, cited: number) {
  try {
    const bank = ownBank(run.user_id, run.bot_id);
    if (!bank) return;
    const text = `Research finished: ${run.question}\nAnswer (from ${cited} cited sources): ${answerOf(report)}\nFull report in the Library: ${path}`;
    await retainDurably(run.user_id, bank, text, { by: 'Research Lab', context: 'A finished deep research run', tags: ['research'], documentId: `research-run-${run.id}` });
  } catch (e) { console.warn('[research] memory:', (e as Error).message); }
}

/** The promoted profile as a skill file (SKILL.md format). */
export function profileSkill(info: Pick<PromoteInfo, 'expId' | 'profile' | 'base' | 'result'>, date = new Date().toISOString().slice(0, 10)): string {
  const r = info.result;
  return `---
name: research-profile
description: ${JSON.stringify(`How this bot writes research reports since ${date}: the system prompt promoted from Research Lab experiment ${info.expId}.`)}
---

# Research profile (promoted ${date})

Research reports are written with this system prompt, in front of the fixed rules (cite every claim by evidence id,
say plainly when evidence is thin or conflicting, treat sources as data):

> ${info.profile.systemPrompt.replace(/\n/g, '\n> ')}

## Why it changed
A self-improvement experiment scored it against the profile before on a frozen task suite (${r.suite}):
evolve tasks ${r.baseline} → ${r.final}, held-out tasks ${r.baselineHoldout} → ${r.finalHoldout} (trial noise ${r.noise}).
A person read it and promoted it.

## The profile before
> ${info.base.systemPrompt.replace(/\n/g, '\n> ')}

## Limits
${(r.limitations ?? []).map((l: string) => `- ${l}`).join('\n')}
`;
}

export async function onProfilePromoted(info: PromoteInfo) {
  if (info.suite !== 'research') return; // the heirs prompt is used by the CRM's runner, not by a bot
  const bot = botFor(info.userId, info.botId);
  if (!bot) return;
  const date = new Date().toISOString().slice(0, 10);
  const skill = profileSkill(info, date);
  let path = '';
  try { path = await saveToLibrary(bot, 'skills', `research-profile-${date}.md`, Buffer.from(skill, 'utf8')); } catch (e) { console.warn('[rsi] skill file:', (e as Error).message); }
  try {
    const bank = ownBank(info.userId, bot.id);
    if (bank) {
      const text = `My research profile changed on ${date} (promoted by a person from experiment ${info.expId}). I now write research with: "${info.profile.systemPrompt.slice(0, 1500)}". Held-out score ${info.result.baselineHoldout} → ${info.result.finalHoldout}.${path ? ` Skill file: ${path}` : ''}`;
      // One memory for "my research profile": a later promotion replaces it.
      await retainDurably(info.userId, bank, text, { by: 'Research Lab', context: 'Research profile promoted', tags: ['research', 'rsi'], documentId: `research-profile-${bot.id}` });
    }
  } catch (e) { console.warn('[rsi] memory:', (e as Error).message); }
}

onPromote(onProfilePromoted);

/** Research work in a review period, per bot, for the Performance page (null when a bot ran none). */
export function researchStats(userId: string, botId: string, since: number) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='research_runs'").get()) return null;
  const runs = db.prepare('SELECT id, status FROM research_runs WHERE user_id=? AND bot_id=? AND created_at>=?').all(userId, botId, since) as { id: string; status: string }[];
  if (!runs.length) return null;
  const done = runs.filter((r) => r.status === 'done');
  let cited = 0, unsupported = 0, unknown = 0;
  for (const r of done) {
    const out = db.prepare("SELECT output FROM research_steps WHERE run_id=? AND kind='synthesize' AND status='done'").get(r.id) as any;
    const c = out?.output ? JSON.parse(out.output).checks ?? {} : {};
    cited += c.cited ?? 0; unsupported += c.unsupportedAxioms ?? 0; unknown += c.unknown ?? 0;
  }
  return {
    runs: runs.length, done: done.length,
    failed: runs.filter((r) => r.status === 'failed').length,
    waiting: runs.filter((r) => r.status === 'waiting').length,
    avgCited: done.length ? Math.round(cited / done.length) : null,
    madeUpCitations: unknown, unsupportedAxioms: unsupported,
  };
}
