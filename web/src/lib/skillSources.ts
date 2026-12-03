import type { LibrarySkill } from '@shared/types';

/** The library's own sources. Skill packs (server/skill-packs.json) bring their own label with each skill. */
export const SOURCE_LABEL: Record<string, string> = { zo: 'Zo', hermes: 'Hermes', anthropic: 'Anthropic' };

/** What to call a skill's source on screen. */
export const sourceLabel = (s: Pick<LibrarySkill, 'source' | 'sourceLabel'>) => s.sourceLabel || SOURCE_LABEL[s.source] || s.source;

/** The sources to offer in a filter: the built-in three always, then every pack the library has skills from, with counts. */
export function sourceOptions(library: LibrarySkill[] | null | undefined): { key: string; label: string; count: number }[] {
  const counts = new Map<string, { label: string; count: number }>();
  for (const k of Object.keys(SOURCE_LABEL)) counts.set(k, { label: SOURCE_LABEL[k], count: 0 });
  for (const s of library ?? []) {
    const c = counts.get(s.source) ?? { label: sourceLabel(s), count: 0 };
    c.count++;
    counts.set(s.source, c);
  }
  const builtin = Object.keys(SOURCE_LABEL);
  const packs = [...counts.keys()].filter((k) => !builtin.includes(k)).sort((a, b) => counts.get(a)!.label.localeCompare(counts.get(b)!.label));
  return [...builtin, ...packs].map((key) => ({ key, ...counts.get(key)! }));
}
