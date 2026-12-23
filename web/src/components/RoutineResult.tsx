import type { Routine } from '@shared/types';
import { relativeShort } from '../lib/time';

const ago = (ts: number) => { const t = relativeShort(ts); return t === 'now' ? 'just now' : t === 'Yesterday' ? 'yesterday' : `${t} ago`; };

/** What to say about a routine's latest run; null before its first one. */
export function routineResultText(r: Routine): string | null {
  if (r.pausedByFailures) return `Paused itself after ${r.failureCount} failed runs in a row${r.lastError ? `: ${r.lastError}` : ''}`;
  if (!r.lastRunAt) return null;
  const when = ago(r.lastRunAt);
  switch (r.lastStatus) {
    case 'ok': return `Last run finished · ${when}`;
    case 'failed': return `Last run failed · ${when}${r.lastError ? `: ${r.lastError}` : ''}`;
    case 'stopped': return `Last run was stopped · ${when}`;
    case 'skipped': return `Last run was skipped · ${when}`;
    // Still queued or running, cut short by a restart, or from before results were kept.
    default: return `Last started ${when}`;
  }
}

/** One line under a routine: how its latest run ended. The full reason is in the tooltip. */
export function RoutineResult({ r }: { r: Routine }) {
  const text = routineResultText(r);
  if (!text) return null;
  return <span className={`routine-result${r.pausedByFailures || r.lastStatus === 'failed' ? ' is-failed' : ''}`} title={text}>{text}</span>;
}
