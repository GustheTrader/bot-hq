/**
 * Which check-in slot is due for a local clock reading.
 *
 * Bot HQ ticks once a minute, so a slot stays "due" for `windowMinutes` after its time: a tick lands a few
 * seconds late, and the minute it runs in can be late too. A check-in time is "HH:MM" on a 24-hour clock
 * (validated by `setCheckins`); anything else stored by an older version is ignored here rather than fired.
 */

/** Minutes from `from` to `to`, both "HH:MM": negative when `to` is earlier in the local day. */
export function minutesBetween(from: string, to: string): number {
  const [fh, fm] = from.split(':').map(Number);
  const [th, tm] = to.split(':').map(Number);
  return th * 60 + tm - (fh * 60 + fm);
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * The first slot whose time has passed by less than `windowMinutes`, or undefined. Slots earlier in the day are
 * only reached when the window is wide enough — which is how the first tick after Bot HQ starts catches up a
 * check-in that was due while the computer was asleep (`CATCH_UP_MIN` in `proactive.ts`).
 */
export function dueSlot(times: readonly string[], hm: string, windowMinutes = 5): string | undefined {
  for (const t of times) {
    if (typeof t !== 'string' || !TIME_RE.test(t)) continue;
    const late = minutesBetween(t, hm);
    if (late >= 0 && late < windowMinutes) return t;
  }
  return undefined;
}
