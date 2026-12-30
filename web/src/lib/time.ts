const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

export const clock = (ts: number) => new Date(ts).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

/** "Fri, Nov 6 3:56 PM" / "Yesterday 11:24 PM" / "Today 9:02 AM" dividers, like screen 01. */
export function dividerLabel(ts: number, now = Date.now()): string {
  const d = new Date(ts);
  const today = new Date(now);
  // Yesterday by the calendar, not by "24 hours ago": a DST day is 23 or 25 hours long, so subtracting
  // a fixed day can land two dates back (or on today) and print a full date where "Yesterday" belongs.
  const y = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (sameDay(d, today)) return `Today ${clock(ts)}`;
  if (sameDay(d, y)) return `Yesterday ${clock(ts)}`;
  const opts: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric' };
  if (d.getFullYear() !== today.getFullYear()) opts.year = 'numeric';
  return `${d.toLocaleDateString('en-US', opts)} ${clock(ts)}`;
}

/** Compact elapsed: "12s", "3m", "1h 4m". */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** Calendar days between two instants by local date (DST-safe): 23:59 → 00:01 next day is 1, not 0. */
const dayDiff = (from: Date, to: Date) =>
  Math.round((Date.UTC(to.getFullYear(), to.getMonth(), to.getDate()) - Date.UTC(from.getFullYear(), from.getMonth(), from.getDate())) / 86_400_000);

/** The calendar day an instant falls on in a time zone, as yyyy-mm-dd. */
export const dayKey = (ts: number, timeZone?: string) =>
  new Date(ts).toLocaleDateString('en-CA', { timeZone });

/**
 * Calendar days between two instants in a named time zone, DST-safe: 23:59 → 00:01 next day is 1, not 0, and
 * the 25-hour day when the clocks go back is still one day. `dayDiff` above does this for the viewer's own
 * zone; a routine's "Next tomorrow" has to be counted in the routine's zone, not the viewer's.
 */
export function daysBetweenIn(from: number, to: number, timeZone?: string): number {
  const [fy, fm, fd] = dayKey(from, timeZone).split('-').map(Number);
  const [ty, tm, td] = dayKey(to, timeZone).split('-').map(Number);
  return Math.round((Date.UTC(ty!, tm! - 1, td!) - Date.UTC(fy!, fm! - 1, fd!)) / 86_400_000);
}

export function relativeShort(ts: number, now = Date.now()): string {
  const s = (now - ts) / 1000;
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  // Elapsed hours only make sense within one day. Past that, two midnights back is "2d" and three is
  // "3d", however many hours the clock happens to show.
  const days = dayDiff(new Date(ts), new Date(now));
  if (days <= 0) return `${Math.floor(s / 3600)}h`;
  if (days === 1) return 'Yesterday';
  return `${days}d`;
}

/** Timer-style duration with seconds: "8s", "1m 23s", "1h 4m". */
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}