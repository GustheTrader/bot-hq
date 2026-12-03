/**
 * Dispatch adapters. `bothq` is the default: a coordinator team fans one case out to a worker
 * through a subagent slot and a Grok-bridge job, under the caps already enforced in routes-grok.ts
 * (GROK_MAX_OPEN_PER_BOT, GROK_MAX_JOBS_PER_DAY) and the subagent cap of 4. The worker's model call
 * is not xAI; the caller passes an Ollama-backed local function.
 *
 * Observers (the human reviewer) are never dispatched. Workers report back with send_to_bot.
 */

import { coordinatorBotId, grokCaps, integrationAllowlist, workerBotIds } from './config.js';
import { HeirSwarmError } from './safety.js';
import type { HeirStore } from './store.js';

export const MAX_SUBAGENTS_PER_PARENT = 4;

export interface TeamMemberPlan {
  role: 'lead' | 'member' | 'observer';
  name: string;
  botId: string | null;
}

export interface TeamPlan {
  kind: 'team';
  name: string;
  brief: string;
  members: TeamMemberPlan[];
}

export function heirTeamPlan(env: NodeJS.ProcessEnv): TeamPlan {
  const lead = coordinatorBotId(env);
  const workers = workerBotIds(env);
  return {
    kind: 'team',
    name: 'Heir Finder',
    brief: 'Research public records for one case at a time. Propose UNVERIFIED heir or estate-representative updates. Do not contact anyone. Do not file a claim. A person reviews the board before any case status changes.',
    members: [
      { role: 'lead', name: 'Heir Coordinator', botId: lead },
      ...workers.map((botId) => ({ role: 'member' as const, name: botId, botId })),
      { role: 'observer', name: 'Human Reviewer', botId: null },
    ],
  };
}

export interface DispatchInput {
  caseId: string;
  botId: string;
  parentBotId: string;
  sourceRef: string;
  prompt: string;
  /** Bot HQ path: run the worker locally after a slot is reserved. Cloudroom ignores this and uses the session result. */
  local: () => Promise<string>;
}

export type DispatchChannel = 'subagent' | 'cloudroom_session';

export type DispatchOutcome =
  | { ok: true; dispatchId: string; channel: DispatchChannel; raw: string; replayed?: boolean }
  | { ok: false; reason: 'bot queue full' | 'daily cap reached' | 'bot not allowed' | 'max subagents' };

export interface SwarmRuntime {
  readonly name: 'bothq' | 'cloudroom';
  parallelism(requested: number): number;
  dispatch(input: DispatchInput): Promise<DispatchOutcome>;
  finish(): Promise<void>;
}

/**
 * In-process Bot HQ dispatch ledger. It records the same acceptance checks as the Grok bridge
 * (allowlist when set, open jobs per bot, rolling 24h cap) and createSubagent's limit of 4.
 * The worker then runs `local` and the result is what send_to_bot would carry back to the lead.
 */
export function createBothqRuntime(store: HeirStore, env: NodeJS.ProcessEnv): SwarmRuntime {
  const allowlist = integrationAllowlist(env);
  const bots = workerBotIds(env);
  const parentBotId = coordinatorBotId(env);
  return {
    name: 'bothq',
    parallelism(requested: number) {
      if (!bots.length) return 0;
      return Math.min(requested, MAX_SUBAGENTS_PER_PARENT, grokCaps(env).openPerBot * bots.length);
    },
    async dispatch(input) {
      if (input.botId && heirTeamPlan(env).members.some((member) => member.role === 'observer' && member.botId === input.botId)) {
        return { ok: false, reason: 'bot not allowed' };
      }
      const slot = store.reserveDispatch({
        env,
        parentBotId: input.parentBotId || parentBotId,
        botId: input.botId,
        sourceRef: input.sourceRef,
        allowlist,
        maxSubagents: MAX_SUBAGENTS_PER_PARENT,
      });
      if (!slot.ok) return slot;
      if (slot.replayed) return { ok: true, dispatchId: slot.dispatchId, channel: 'subagent', raw: '', replayed: true };
      try {
        const raw = await input.local();
        store.finishDispatch(slot.dispatchId, 'done');
        return { ok: true, dispatchId: slot.dispatchId, channel: 'subagent', raw };
      } catch (err) {
        store.finishDispatch(slot.dispatchId, 'error');
        throw err;
      }
    },
    async finish() { /* slots are released per job; the team plan is audit-only */ },
  };
}

export function assertDispatchAllowed(env: NodeJS.ProcessEnv): void {
  if (integrationAllowlist(env) && workerBotIds(env).length === 0) {
    throw new HeirSwarmError('GROK_INTEGRATION_BOT_IDS is set and does not name a worker. No heir job was dispatched.', 'bot_not_allowed');
  }
}
