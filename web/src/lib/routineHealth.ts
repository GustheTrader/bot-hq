import type { Routine } from '@shared/types';

/**
 * Why a routine failed, folded into the bucket that decides what a person does about it.
 * An auth or subscription failure is one fix; a logic failure is a different job entirely.
 */
export type Cause = 'auth' | 'timeout' | 'logic';

export function causeOf(error: string | null): Cause {
  const e = (error ?? '').toLowerCase();
  if (/401|403|unauthori[sz]ed|authenticat|forbidden|subscription|api key|credential|token expired|sign in|login/.test(e)) return 'auth';
  if (/timeout|timed out|terminated|killed|unknown_execution|deadline|etimedout|econnreset/.test(e)) return 'timeout';
  return 'logic';
}

export const CAUSE_ORDER: Cause[] = ['auth', 'timeout', 'logic'];

export interface RoutineHealth {
  /** Every routine on the account, in the order the server sent them. */
  all: Routine[];
  /** Switched on: these are the ones that should be firing. */
  running: Routine[];
  /** Switched off, by a person or by Bot HQ after too many failures. */
  paused: Routine[];
  /** On and broken: the only routines that belong in a cause group. */
  failing: Routine[];
  /** On and not broken, including ones that have not run yet. */
  healthy: Routine[];
  /** Failing routines by cause, in CAUSE_ORDER, empty causes left out. */
  groups: [Cause, Routine[]][];
  /** Share of the switched-on routines whose last run finished, 1 when nothing is switched on. */
  successRate: number;
  /** Failed runs in a row, the worst of any routine. */
  worstStreak: number;
}

/**
 * Splits the routines for the health screen, with each routine in exactly one list. A paused routine keeps its last
 * failure and its error line — Bot HQ pauses a routine *because* its runs failed — so it used to show up twice: once
 * in its cause group and once under Paused. A parked routine is not failing now; it belongs under Paused only.
 */
export function routineHealth(routines: Routine[]): RoutineHealth {
  const running = routines.filter((r) => r.enabled);
  const paused = routines.filter((r) => !r.enabled);
  const failing = running.filter((r) => r.lastStatus === 'failed');
  const healthy = running.filter((r) => r.lastStatus !== 'failed');
  const clean = running.filter((r) => r.lastStatus === 'ok');
  const byCause = new Map<Cause, Routine[]>();
  for (const r of failing) {
    const c = causeOf(r.lastError);
    const list = byCause.get(c);
    if (list) list.push(r); else byCause.set(c, [r]);
  }
  return {
    all: routines,
    running,
    paused,
    failing,
    healthy,
    groups: CAUSE_ORDER.filter((c) => byCause.has(c)).map((c) => [c, byCause.get(c)!]),
    successRate: running.length ? clean.length / running.length : 1,
    worstStreak: Math.max(0, ...routines.map((r) => r.failureCount)),
  };
}