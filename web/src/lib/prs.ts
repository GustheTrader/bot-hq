import type { PrSummary } from '@shared/pr-types';
import type { PrLink } from './prLinks';

/** Pull requests already asked for, so each is fetched once however many messages or renders name it. */
interface Entry { at: number; pending: Promise<void>; pr?: PrSummary | null }
const entries = new Map<string, Entry>();
const FRESH_MS = 2 * 60_000;

/** What is known now: undefined while it loads, null when it cannot be read. */
export const knownPr = (link: PrLink) => entries.get(link.key)?.pr;

/** Fetches the pull request unless that was just done. Never rejects: a failure only means there is no card. */
export function loadPr(link: PrLink): Promise<void> {
  const had = entries.get(link.key);
  if (had && Date.now() - had.at < FRESH_MS) return had.pending;
  // An older answer stays on show while a newer one is fetched.
  const entry: Entry = { at: Date.now(), pr: had?.pr, pending: Promise.resolve() };
  entry.pending = fetch(`/api/github-pr?${new URLSearchParams({ owner: link.owner, repo: link.repo, number: String(link.number) })}`, { credentials: 'include' })
    .then(async (r) => (r.ok ? ((await r.json()) as { pr: PrSummary | null }).pr : null))
    .catch(() => null)
    .then((pr) => { entry.pr = pr ?? entry.pr ?? null; });
  entries.set(link.key, entry);
  return entry.pending;
}
