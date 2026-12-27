import type { Bot } from '@shared/types';
import { ApiError } from './api';

/** An agent Grok Central can hand work to (server/src/grok-central.ts). */
export interface CrewMember { id: string; name: string; label: string; harness: string; provider: string | null; model: string | null; tier: 'open' | 'plan' | 'unknown' }
export interface GrokCentral {
  signedIn: boolean;
  /** Whether this person may sign Grok in or out (a team member may not). */
  manage: boolean;
  botId: string | null;
  /** False when the bot's engine was changed to something other than Grok. */
  onGrok: boolean | null;
  models: string[];
  openModel: { id: string; ready: boolean };
  crew: CrewMember[];
}

async function req<T>(method: string, path = '', body?: unknown): Promise<T> {
  const res = await fetch(`/api/grok-central${path}`, {
    method, credentials: 'include',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new ApiError(res.status, ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? res.statusText);
  return res.json() as Promise<T>;
}

export const grokCentral = {
  state: () => req<GrokCentral>('GET'),
  /** Where the sidebar's Grok Bot link goes: the owner's own bot, or Grok's home page. */
  botLink: () => req<{ url: string }>('GET', '/bot-link'),
  setup: () => req<{ bot: Bot }>('POST', '/setup'),
  setModel: (model: string | null) => req<{ bot: Bot }>('PATCH', '/model', { model }),
};
