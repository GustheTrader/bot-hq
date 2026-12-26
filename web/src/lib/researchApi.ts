import { ApiError } from './api';

/** /api/research: the Research Lab. */

export type RunStatus = 'queued' | 'running' | 'waiting' | 'paused' | 'done' | 'failed' | 'cancelled';
export interface ResearchRun {
  id: string; bot_id: string; question: string; status: RunStatus; budget_calls: number; used_calls: number;
  report_path: string | null; card_id: string | null; error: string | null; created_at: number; updated_at: number; finished_at: number | null;
  max_tokens: number; used_tokens: number; deadline_at: number | null; max_rounds: number; round: number; approve_plan: number;
  /** Set while status is waiting: what the run needs from a person. */
  waiting: 'plan' | 'budget' | null;
}
export interface ResearchStep { seq: number; kind: string; label: string; status: 'pending' | 'running' | 'done' | 'failed' | 'skipped'; error: string | null; attempts: number }
export interface ResearchEvidence { eid: string; kind: 'paper' | 'web'; title: string; url: string | null; meta: string; excerpt: string }
export interface ResearchPlan { sub_questions: string[]; paper_queries: string[]; web_queries: string[] }
export interface RunDetail { run: ResearchRun; steps: ResearchStep[]; evidence: ResearchEvidence[]; plan: ResearchPlan | null; report: string | null; checks: { cited: number; unknown: number; uncitedSentences: number; evidence: number } | null }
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
  start: (botId: string, question: string, opts: { budget?: number; rounds?: number; minutes?: number; approvePlan?: boolean } = {}) =>
    req<{ run: ResearchRun }>('POST', '/runs', { botId, question, ...opts }),
  act: (id: string, action: 'cancel' | 'pause' | 'resume' | 'finish') => req<{ run: ResearchRun }>('POST', `/runs/${id}/${action}`),
  approve: (id: string, plan: Partial<ResearchPlan>) => req<{ run: ResearchRun }>('POST', `/runs/${id}/approve`, plan),
  extend: (id: string, more: { calls?: number; tokens?: number; minutes?: number }) => req<{ run: ResearchRun }>('POST', `/runs/${id}/extend`, more),
};

export interface RsiProfile { systemPrompt: string; responseInstruction: string; contextPolicy: string; contextMaxChars: number; includeSourceIds: boolean; toolPolicy: string }
/** What improves: how reports are written, or how the Lost Assets CRM looks for heirs. */
export type RsiSuite = 'research' | 'heirs';
export interface RsiExperiment {
  id: string; suite: RsiSuite; status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'; phase: string; rounds: number; trials: number;
  max_tokens: number; used_tokens: number; error: string | null; promoted_at: number | null; created_at: number; finished_at: number | null;
}
export interface RsiResult { noise: number; baseline: number; final: number; baselineHoldout: number; finalHoldout: number; changed: boolean; recommend: boolean; profile: RsiProfile; limitations: string[] }
export interface RsiDetail {
  experiment: RsiExperiment; base: RsiProfile; result: RsiResult | null; trialsDone: number;
  rounds: { round: number; candidate: RsiProfile | null; rationale: string; rejected: string | null; score: number | null; accepted: boolean }[];
  suite: { version: string; description: string; evolve: number; heldout: number };
}
export interface ActiveProfile { profile: RsiProfile; id: string | null; expId: string | null; since: number | null }

export const rsiApi = {
  profile: (suite: RsiSuite) => req<ActiveProfile>('GET', `/profile?suite=${suite}`),
  revert: (suite: RsiSuite) => req<ActiveProfile>('POST', `/profile/revert?suite=${suite}`),
  list: () => req<{ suites: RsiSuite[]; experiments: RsiExperiment[] }>('GET', '/rsi'),
  get: (id: string) => req<RsiDetail>('GET', `/rsi/${id}`),
  start: (opts: { rounds: number; trials: number; suite: RsiSuite }) => req<{ experiment: RsiExperiment }>('POST', '/rsi', opts),
  act: (id: string, action: 'cancel' | 'resume' | 'promote', body?: object) => req<unknown>('POST', `/rsi/${id}/${action}`, body),
};

let allowedCache: Promise<boolean> | null = null;
/** Whether this account has the Research Lab (asked once per page load). */
export const researchAllowed = () => (allowedCache ??= researchApi.status().then((s) => s.allowed).catch(() => false));
