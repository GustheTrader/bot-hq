import { daysBetweenIn } from './time';

/**
 * "Next today 8:00 AM", shown in the routine's own time zone so it matches its schedule text.
 *
 * "Tomorrow" is the next calendar day in that zone, not the instant 24 hours from now: on the 25-hour day when
 * the clocks go back, `now + 86_400_000` is still today, so a run due tomorrow was labelled with its weekday
 * ("Next Mon 9:00 AM") for the first hour of that day. Counted by calendar day, as `dividerLabel` does.
 */
export function nextRunLabel(ts: number | null, timeZone?: string, now = Date.now()): string {
  if (!ts) return '';
  let tz = timeZone || undefined;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { tz = undefined; }
  const day = new Date(ts).toLocaleDateString('en-US', { weekday: 'short', timeZone: tz });
  const time = new Date(ts).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz });
  const days = daysBetweenIn(now, ts, tz);
  const rel = days === 0 ? 'today' : days === 1 ? 'tomorrow' : day;
  return `Next ${rel} ${time}`;
}
