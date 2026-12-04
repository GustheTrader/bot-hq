import { db } from './db.js';
import { env } from './env.js';

/**
 * Who owns the bots' computer: the account with the primary engine (the agent that already ran there before Bot HQ).
 * Its workspace (the owner and the team members working in it, whose sessions carry the owner's id) uses the
 * computer's own sign-ins: GitHub, model keys and subscriptions. Any other account starts clean.
 */
export const ownsComputer = (userId: string) => !!db.prepare("SELECT 1 FROM bots WHERE user_id=? AND engine='primary'").get(userId);

/**
 * The model a bot of another account starts on: the free open-weight one this computer serves (FREE_PROVIDER /
 * FREE_MODEL), copied from the primary agent's provider list, and nothing else of the owner's model settings.
 */
export function freeModelConfig(primary: any, provider = env.freeProvider, model = env.freeModel, served?: Record<string, unknown>): Record<string, unknown> {
  // Served through Bot HQ (free-llm.ts): an entry made for this bot, not one copied from the owner's settings.
  const entry = served ?? primary?.providers?.[provider];
  return entry ? { providers: { [provider]: entry }, model: { default: model, provider } } : {};
}
