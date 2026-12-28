import type { Bot } from '@shared/types';
import { ApiError } from './api';

/** A long job of the Hermes + Pi bot's durable worker (server/src/pi-durable.ts). */
export interface DurableJob { id: string; title: string; task: string; status: 'running' | 'done' | 'failed' | 'stopped'; answer: string | null; error: string | null; createdAt: number; finishedAt: number | null }
export interface HermesPi {
  /** Only the computer's owner has it: the worker has a shell there. */
  allowed: boolean;
  botId: string | null;
  model: { id: string; ready: boolean };
  jobs: DurableJob[];
}

async function req<T>(method: string, path = ''): Promise<T> {
  const res = await fetch(`/api/hermes-pi${path}`, { method, credentials: 'include' });
  if (!res.ok) throw new ApiError(res.status, ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? res.statusText);
  return res.json() as Promise<T>;
}

export const hermesPi = {
  state: () => req<HermesPi>('GET'),
  setup: () => req<{ bot: Bot }>('POST', '/setup'),
  stop: (id: string) => req<{ job: DurableJob }>('POST', `/jobs/${encodeURIComponent(id)}/stop`),
};
