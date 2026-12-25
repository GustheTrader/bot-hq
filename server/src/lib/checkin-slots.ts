/**
 * Which check-in slot is due for a local clock reading.
 *
 * Bot HQ ticks once a minute, so a slot stays "due" for `windowMinutes` after its time: a tick lands a few
 * seconds late, the minute it runs in can be late, and a computer that slept or a process that just started can
 * be much later than that (see `windowFor`). A check-in time is "HH:MM" on a 24-hour clock (validated by
 * `setCheckins`); anything else stored by an older version is ignored here rather than fired.
 */

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** A tick may be this late and still fire — one minute of ticking plus a slow loop. */
export const SLOT_WINDOW_MIN = 5;
/** The most a machine can be behind and still get its check-in: a night's sleep, not a week. */
export const MAX_CATCH_UP_MIN = 120;

/** Minutes from `from` to `to`, both "HH:MM": negative when `to` is earlier in the local day. */
export function minutesBetween(from: string, to: string): number {
  const [fh, fm] = from.split(':').map(Number);
  const [th, tm] = to.split(':').map(Number);
  return th * 60 + tm - (fh * 60 + fm);
}

/**
 * How far back this tick may look: everything that fell due since the last tick, plus the grace a late tick
 * always gets, capped at `MAX_CATCH_UP_MIN`. `elapsedMinutes` is null for the first tick after Bot HQ starts,
 * where nothing is known about the machine before the process — a restart gets the full window so a check-in
 * that fell due while Bot HQ was not running still arrives.
 */
export function windowFor(elapsedMinutes: number | null): number {
  if (elapsedMinutes === null || !Number.isFinite(elapsedMinutes)) return MAX_CATCH_UP_MIN;
  const covered = Math.round(Math.max(0, elapsedMinutes)) + SLOT_WINDOW_MIN;
  return Math.min(MAX_CATCH_UP_MIN, Math.max(SLOT_WINDOW_MIN, covered));
}

/**
 * The slot to fire for a local clock reading: the earliest time that fell due within `windowMinutes` and is later
 * than `firedThrough` (the last slot already delivered today), or undefined. Earliest rather than first-stored,
 * because `setCheckins` keeps the order the caller gave. Slots at or before `firedThrough` are done for the day —
 * check-ins fire in order, so a wide catch-up window must not re-deliver one that went out this morning.
 */
export function dueSlot(
  times: readonly string[],
  hm: string,
  windowMinutes = SLOT_WINDOW_MIN,
  firedThrough?: string,
): string | undefined {
  let best: string | undefined;
  let bestLate = -Infinity;
  for (const t of times) {
    if (typeof t !== 'string' || !TIME_RE.test(t)) continue;
    if (firedThrough && minutesBetween(firedThrough, t) <= 0) continue;
    const late = minutesBetween(t, hm);
    // Earlier in the day means later from now, so the largest late within the window is the earliest slot.
    if (late >= 0 && late < windowMinutes && late > bestLate) {
      best = t;
      bestLate = late;
    }
  }
  return best;
}

/** The "HH:MM" part of a stored `last_fired` key ("YYYY-MM-DD HH:MM") when it belongs to `date`. */
export function firedSlot(lastFired: unknown, date: string): string | undefined {
  if (typeof lastFired !== 'string' || !lastFired.startsWith(`${date} `)) return undefined;
  return lastFired.slice(date.length + 1);
}

/**
 * How far back a user's tick may look: whatever the tick itself covers, and at least everything after the slot
 * already delivered today. Without the second half a catch-up loses the rest of the day — a restart that catches
 * up 09:00 at 10:15 shrinks the window back to minutes on the next tick, so the 10:00 check-in is never reached.
 */
export function userWindow(elapsedMinutes: number | null, fired: string | undefined, hm: string): number {
  const base = windowFor(elapsedMinutes);
  if (!fired) return base;
  return Math.max(base, windowFor(minutesBetween(fired, hm)));
}
