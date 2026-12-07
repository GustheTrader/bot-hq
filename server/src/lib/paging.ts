/**
 * Page sizes that come from a query string. A missing, unreadable or non-positive value is the default,
 * never NaN: `slice(0, NaN)` returns an empty page and `slice(0, -5)` drops items off the end.
 */
export function pageSize(raw: string | undefined, fallback: number, max: number): number {
  const n = Math.trunc(Number(raw));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, max) : fallback;
}

/** The apps catalogue: 120 at a time by default, 200 at most. */
export const appLimit = (raw: string | undefined): number => pageSize(raw, 120, 200);
