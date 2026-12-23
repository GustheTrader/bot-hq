import type { Toolkit } from '@shared/types';
import { api, openPopup, type AppsResponse } from './api';

const MAX_SHOWN = 8;

/** The `@word` being typed right before the caret: an @ at the start or after a space (so not an email address). */
export function mentionToken(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(?:^|\s)@([^\s@]*)$/.exec(before);
  return m ? { start: before.length - m[1].length - 1, query: m[1] } : null;
}

export const isUsable = (a: Toolkit) => a.connected || a.noAuth;

/**
 * Apps for what was typed after the @, best first. Connected ones match anywhere in the name; the rest only at the
 * start of a word, and only once something is typed, so ordinary text rarely offers to connect something.
 */
export function matchApps(apps: Toolkit[], query: string): Toolkit[] {
  const q = query.toLowerCase();
  const rank = (a: Toolkit): number => {
    const name = a.name.toLowerCase();
    const mine = isUsable(a) ? 0 : 10;
    if (!q) return a.connected ? 0 : -1;
    if (name === q || a.slug === q) return mine;
    if (name.startsWith(q) || a.slug.startsWith(q)) return mine + 1;
    if (name.split(/[\s\-_.]+/).some((w) => w.startsWith(q))) return mine + 2;
    return a.connected && name.includes(q) ? 3 : -1;
  };
  return apps.map((app) => ({ app, r: rank(app) })).filter((x) => x.r >= 0).sort((a, b) => a.r - b.r).slice(0, MAX_SHOWN).map((x) => x.app);
}

/** Swaps the typed `@word` for the app's name, with one space after it, and says where the caret goes. */
export function applyMention(text: string, start: number, caret: number, name: string): { text: string; caret: number } {
  const after = text.slice(caret);
  const head = `${text.slice(0, start)}@${name}`;
  return { text: head + (/^\s/.test(after) ? '' : ' ') + after, caret: head.length + 1 };
}

/** The catalogue's popular apps plus every connected one. Empty when connected apps are off on the server. */
export function mentionable(r: Pick<AppsResponse, 'apps' | 'connectedApps'>): Toolkit[] {
  const connected = r.connectedApps ?? [];
  return [...connected, ...r.apps.filter((a) => !connected.some((c) => c.slug === a.slug))];
}

let cache: { version: number; apps: Promise<Toolkit[]> } | null = null;

/** Fetched on the first @ and shared; again only after a connection changed (`version`) or a failed try. */
export function loadMentionApps(version: number): Promise<Toolkit[]> {
  if (cache?.version === version) return cache.apps;
  const entry = { version, apps: api.apps('', '', 200).then(mentionable) };
  cache = entry;
  entry.apps.catch(() => { if (cache === entry) cache = null; });
  return entry.apps;
}

/** Starts connecting an app in a popup, like Connect Apps does. Call it straight from a click or key press. */
export async function connectApp(slug: string): Promise<void> {
  const popup = openPopup('about:blank');
  try {
    const { redirectUrl } = await api.connect(slug);
    if (popup) popup.location.href = redirectUrl;
    else if (!window.open(redirectUrl, '_blank')) throw new Error('allow pop-ups for this site and try again');
  } catch (e) {
    popup?.close();
    throw e;
  }
}
