/**
 * The sentence a failed agent run shows the person.
 *
 * The model service sometimes ends a run with a bare machine code instead of a sentence — the live server's log
 * repeats `Error: unknown_execution` — and the turn's notice row then read "Something went wrong:
 * unknown_execution", which says nothing a person can act on. A readable message is passed through unchanged;
 * a bare code is named and given the two things the person can actually do.
 */
const CODE = /^[a-z][a-z0-9_]*$/;

export function describeRunError(e: unknown, max = 300): string {
  const raw = (e instanceof Error ? e.message : typeof e === 'string' ? e : '').trim();
  if (!raw) return 'the run failed';
  // A provider code is short and machine-shaped; anything long is text, even when it happens to look like one.
  if (raw.length <= 60 && CODE.test(raw)) return `the model service reported "${raw}". Try again, or pick another model for this bot in Settings.`;
  return raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
}
