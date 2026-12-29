import type { Routine } from '@shared/types';

/**
 * Why a routine failed, folded into the bucket that decides what a person does about it.
 * An auth or subscription failure is one fix; a logic failure is a different job entirely.
 */
export type Cause = 'auth' | 'timeout' | 'logic';
const CAUSES: Cause[] = ['auth', 'timeout', 'logic'];

export function causeOf(error: string | null): Cause {
  const e = (error ?? '').toLowerCase();
  if (/401|403|unauthori[sz]ed|authenticat|forbidden|subscription|api key|credential|token expired|sign in|login/.test(e)) return 'auth';
  if (/timeout|timed out|terminated|killed|unknown_execution|deadline|etimedout|econnreset/.test(e)) return 'timeout';
  return 'logic';
}

/** Failing: its latest run failed and it is on, or it paused itself over it. One the person paused is just paused. */
export const isFailing = (r: Routine) => r.pausedByFailures || (r.enabled && r.lastStatus === 'failed');

/** Every routine in exactly one place: failing (by cause), healthy, unproven (missed a run, stopped, skipped, running or new), or paused. */
export function sortRoutines(all: Routine[]) {
  const failing = all.filter(isFailing);
  const rest = all.filter((r) => !isFailing(r));
  const on = rest.filter((r) => r.enabled);
  return {
    failing,
    groups: CAUSES.map((c) => [c, failing.filter((r) => causeOf(r.lastError) === c)] as [Cause, Routine[]]).filter(([, list]) => list.length > 0),
    healthy: on.filter((r) => r.lastStatus === 'ok' && r.overdueSince == null),
    unproven: on.filter((r) => r.lastStatus !== 'ok' || r.overdueSince != null),
    paused: rest.filter((r) => !r.enabled),
  };
}

/** When the next routine is due after `now`: the moment the page's picture goes stale. */
export const nextDue = (all: Routine[], now: number): number | null => {
  const times = all.flatMap((r) => (r.enabled && r.nextRunAt != null && r.nextRunAt > now ? [r.nextRunAt] : []));
  return times.length ? Math.min(...times) : null;
};
