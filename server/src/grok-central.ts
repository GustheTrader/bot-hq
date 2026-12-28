import { db } from './db.js';
import { env } from './env.js';
import { engineDefault } from './engine.js';
import { HQ_FREE, freeChat } from './free-llm.js';
import { HQ_AUTO } from './model-router.js';
import { addUsage, workspaceFor } from './access.js';
import { canReach } from './spaces.js';

/**
 * Bot Central's lead: the account's Grok bot (the page was called Grok Central, which these files keep). It runs on the account's own Grok sign-in (Hermes provider
 * xai-oauth), plans and checks, and hands the volume of the work to agents and models that cost less:
 *
 *   send_to_bot      work that needs an agent (tools, files, a screen)
 *   ask_open_model   work that is only reading and writing text, on the open model or its backups (free-llm.ts)
 *
 * It is an ordinary bot with bots.central=1, one per workspace, made by routes-grok-central.ts once Grok is signed in.
 */

export const GROK_PROVIDER = 'xai-oauth';

export const centralBotId = (userId: string): string | null =>
  (db.prepare('SELECT id FROM bots WHERE user_id=? AND central=1 LIMIT 1').get(userId) as any)?.id ?? null;

// ---------- what each teammate costs ----------

/** open = open-weight or served free; plan = a signed-in subscription or a paid closed model; unknown = can't tell. */
export type CostTier = 'open' | 'plan' | 'unknown';

const CLOSED = /(^|[/:])(claude|gpt-(?!oss)|chatgpt|o\d|codex|grok|gemini)/i;
const OPEN = /(deepseek|qwen|llama|glm|kimi|minimax|mistral|mixtral|devstral|gemma|gpt-oss|nemotron|phi-|olmo)/i;
const CLOSED_PROVIDERS = new Set(['anthropic', 'openai-codex', 'openai-api', 'xai', 'xai-oauth', 'gemini']);

export function costTier(b: { harness?: string | null; provider?: string | null; model?: string | null }): CostTier {
  const harness = b.harness || 'hermes';
  if (harness === 'claude-code' || harness === 'codex' || harness === 'gemini') return 'plan';
  if (b.provider === HQ_FREE) return 'open';
  if (b.provider === HQ_AUTO) return 'unknown'; // picks a model per call, and its hard calls may go to a paid one
  if (b.provider && CLOSED_PROVIDERS.has(b.provider)) return 'plan';
  const model = b.model ?? '';
  if (CLOSED.test(model)) return 'plan';
  return OPEN.test(model) ? 'open' : 'unknown';
}

export interface CrewMember { id: string; name: string; label: string; harness: string; provider: string | null; model: string | null; tier: CostTier }

const RANK: Record<CostTier, number> = { open: 0, unknown: 1, plan: 2 };

/** The agents this bot can hand work to, cheapest first, each with the model it really runs on. */
export function crewFor(userId: string, botId: string): CrewMember[] {
  const from = db.prepare('SELECT space_id, is_primary, central FROM bots WHERE id=? AND user_id=?').get(botId, userId) as any;
  if (!from) return [];
  const rows = db.prepare("SELECT * FROM bots WHERE user_id=? AND id<>? AND COALESCE(hidden,0)=0 AND COALESCE(kind,'agent')<>'team' ORDER BY created_at").all(userId, botId) as any[];
  return rows.filter((b) => canReach(from, b)).map((b) => {
    const harness: string = b.harness ?? 'hermes';
    // A Hermes bot with nothing picked runs on its engine's own default.
    const def = harness === 'hermes' && (!b.provider || !b.model) ? engineDefault(b.id) : null;
    const provider: string | null = harness === 'hermes' ? b.provider ?? def?.provider ?? null : null;
    // The default model belongs to the default provider: it says nothing about another one.
    const model: string | null = harness === 'hermes' ? b.model ?? (!b.provider || b.provider === def?.provider ? def?.model ?? null : null) : b.harness_model ?? null;
    return { id: b.id, name: b.name, label: b.label ?? '', harness, provider, model, tier: costTier({ harness, provider, model }) };
  }).sort((a, b) => RANK[a.tier] - RANK[b.tier]);
}

const TIER_WORDS: Record<CostTier, string> = { open: 'low cost', plan: 'uses a subscription or paid model', unknown: 'cost not known' };

/** The lead's briefing, added to its instructions each turn. Changes only when the crew or its models change. */
export function centralPrompt(userId: string, botId: string, owner: string): string {
  const crew = crewFor(userId, botId).map((m) => `- ${m.name}${m.label ? ` (${m.label})` : ''}: ${m.model ?? 'default model'}${m.harness === 'hermes' ? '' : ` in ${m.harness}`}, ${TIER_WORDS[m.tier]}`).join('\n');
  return `
## You are Bot Central
You run on ${owner}'s Grok plan and lead the team. Your thinking is the expensive part, so spend it on understanding the request, planning, deciding and checking. Hand the volume of the work to what costs less:
- ask_open_model: drafting, summarizing, extracting, classifying, rewriting and first-pass analysis of text you already have. It runs on ${env.freeModel} (or, when that is down, a backup the owner set up; the answer then says which), has no tools and no memory, and sees only what you send, so include everything a task needs. Send independent pieces together in one call. Do not put passwords, keys or other secrets in it.
- send_to_bot: work that needs an agent's tools, files, apps or screen. Pick the lowest-cost agent whose role fits; use one on a subscription only when the job needs it.
- Do it yourself when it is short, when handing it over takes longer than doing it, or when it needs your judgment. Avoid delegate_task for bulk work: its subagents run on Grok too.
Give each piece a clear goal, the material it needs and what a finished answer looks like. Read what comes back before you use it: correct it, send it back or redo it if it is wrong, and never pass on a claim you have not checked as if you had. Then give ${owner} one answer, and say in a line who did what when you handed work over.
${crew ? `\n### Your crew, lowest cost first\n${crew}\n` : '\nThere are no other agents yet: use ask_open_model, or suggest a Bot worth adding.\n'}`;
}

// ---------- ask_open_model ----------

export const MAX_OPEN_TASKS = 6;
const MAX_TASK_CHARS = 100_000;

/** Runs up to six self-contained text tasks at once on the open model. One failing never loses the others. */
export async function runOpenTasks(userId: string, botId: string, raw: unknown, chat: typeof freeChat = freeChat): Promise<{ output: string; summary: string }> {
  const tasks = (Array.isArray(raw) ? raw : [raw]).map((t) => (typeof t === 'string' ? t.trim() : '')).filter(Boolean);
  if (!tasks.length) return { output: 'Give at least one task, as text.', summary: 'No task given' };
  if (tasks.length > MAX_OPEN_TASKS) return { output: `At most ${MAX_OPEN_TASKS} tasks at once. Send the rest in another call.`, summary: 'Too many tasks' };
  const long = tasks.findIndex((t) => t.length > MAX_TASK_CHARS);
  if (long >= 0) return { output: `Task ${long + 1} is too long (over ${MAX_TASK_CHARS} characters). Split it.`, summary: 'Task too long' };
  const used = { open: { inputTokens: 0, outputTokens: 0 }, backup: { inputTokens: 0, outputTokens: 0 } };
  const by: string[] = [];
  const done = await Promise.allSettled(tasks.map((t, i) => chat([
    { role: 'system', content: 'You do one self-contained task for a lead agent. Answer with the result only, complete and exact. If something you need is missing, say what instead of guessing.' },
    { role: 'user', content: t },
  ], {
    onUsage: (n, prompt) => { const u = by[i] ? used.backup : used.open; u.inputTokens += prompt; u.outputTokens += n - prompt; },
    // A backup may be another provider's model, so the lead is told when one answered.
    onTarget: (to) => { if (to.name !== 'ollama-cloud') by[i] = `(Answered by the backup, ${to.model} on ${to.name}.)\n`; },
  })));
  // The open model costs nothing per token. A backup may, so its tokens are priced like a turn's and count toward the limit.
  const to = { workspaceId: workspaceFor(userId), botId };
  if (used.open.inputTokens + used.open.outputTokens) addUsage({ ...to, ...used.open, usd: 0, kind: 'open-model' });
  if (used.backup.inputTokens + used.backup.outputTokens) addUsage({ ...to, ...used.backup, kind: 'open-model-backup' });
  const ok = done.filter((d) => d.status === 'fulfilled').length;
  const output = done.map((d, i) => {
    const head = tasks.length > 1 ? `## Task ${i + 1}\n` : '';
    return head + (d.status === 'fulfilled' ? (by[i] ?? '') + d.value : `FAILED: ${String((d.reason as any)?.message ?? d.reason).slice(0, 300)}`);
  }).join('\n\n');
  return { output, summary: ok === tasks.length ? `${ok} ${ok === 1 ? 'task' : 'tasks'} done` : `${ok} of ${tasks.length} tasks done` };
}
