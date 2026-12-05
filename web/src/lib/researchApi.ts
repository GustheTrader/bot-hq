import { ApiError } from './api';

/** /api/research: the Research Lab. */

export type RunStatus = 'queued' | 'running' | 'paused' | 'done' | 'failed' | 'cancelled';
export interface ResearchRun {
  id: string; bot_id: string; question: string; status: RunStatus; budget_calls: number; used_calls: number;
  report_path: string | null; card_id: string | null; error: string | null; created_at: number; updated_at: number; finished_at: number | null;
}
export interface ResearchStep { seq: number; kind: string; label: string; status: 'pending' | 'running' | 'done' | 'failed'; error: string | null; attempts: number }
export interface ResearchEvidence { eid: string; kind: 'paper' | 'web'; title: string; url: string | null; meta: string; excerpt: string }
export interface RunDetail { run: ResearchRun; steps: ResearchStep[]; evidence: ResearchEvidence[]; report: string | null; checks: { cited: number; unknown: number; uncitedSentences: number; evidence: number } | null }
export interface ResearchStatus { allowed: boolean; sources: { consensus: boolean; firecrawl: boolean } | null; usage: { source: string; calls: number; credits: number; failed: number }[] }

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/research${path}`, {
    method, credentials: 'include',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
    throw new ApiError(res.status, msg);
  }
  return res.json() as Promise<T>;
}

export const researchApi = {
  status: () => req<ResearchStatus>('GET', '/status'),
  runs: () => req<{ runs: ResearchRun[] }>('GET', '/runs'),
  run: (id: string) => req<RunDetail>('GET', `/runs/${id}`),
  start: (botId: string, question: string, budget?: number) => req<{ run: ResearchRun }>('POST', '/runs', { botId, question, budget }),
  act: (id: string, action: 'cancel' | 'pause' | 'resume') => req<{ run: ResearchRun }>('POST', `/runs/${id}/${action}`),
};

let allowedCache: Promise<boolean> | null = null;
/** Whether this account has the Research Lab (asked once per page load). */
export const researchAllowed = () => (allowedCache ??= researchApi.status().then((s) => s.allowed).catch(() => false));
