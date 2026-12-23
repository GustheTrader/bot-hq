import { useEffect, useMemo, useRef, useState } from 'react';
import type { Bot, Toolkit } from '@shared/types';
import { api } from '../lib/api';
import { isUsable, loadMentionApps, matchApps, mentionToken } from '../lib/appMentions';
import { useStore } from '../store';
import { ToolkitLogo } from './ToolkitLogo';

export const APP_LIST_ID = 'composer-app-list';
export const appOptionId = (a: Toolkit) => `${APP_LIST_ID}-${a.slug}`;

/** The apps to offer for the `@word` at the caret, and which one is highlighted. Nothing to offer means no list. */
export function useAppMentions(bot: Bot, text: string, caret: number) {
  const version = useStore((s) => s.connectionsVersion);
  const bots = useStore((s) => s.bots);
  const [apps, setApps] = useState<Toolkit[]>([]);
  const [people, setPeople] = useState<string[]>([]);
  const [index, setIndex] = useState(0);
  const [closedAt, setClosedAt] = useState<number | null>(null);
  const token = mentionToken(text, caret);
  const typing = !!token;
  const start = token?.start;
  const query = token?.query;

  // Without the list (apps are off, or it did not load), @ is plain text as before.
  useEffect(() => {
    if (!typing) return;
    let alive = true;
    loadMentionApps(version).then((a) => { if (alive) setApps(a); }).catch(() => {});
    return () => { alive = false; };
  }, [typing, version]);
  const teamId = bot.kind === 'team' ? bot.id : null;
  useEffect(() => {
    if (!typing || !teamId) return;
    let alive = true;
    api.teamMembers(teamId).then((r) => { if (alive) setPeople(r.members.map((m) => m.name)); }).catch(() => {});
    return () => { alive = false; };
  }, [typing, teamId]);

  useEffect(() => { setClosedAt(null); }, [start]);
  useEffect(() => { setIndex(0); }, [start, query]);

  const list = useMemo(() => {
    if (query === undefined || start === closedAt) return [];
    // A bot's or teammate's full name is a mention of them: no list, so Enter sends as it always did.
    const q = query.toLowerCase();
    if (bots.some((b) => b.name.toLowerCase() === q) || people.some((n) => n.toLowerCase() === q)) return [];
    return matchApps(apps, query);
  }, [apps, bots, people, query, start, closedAt]);

  return {
    token, list, active: Math.min(index, list.length - 1), setActive: setIndex,
    move: (by: number) => setIndex((i) => (Math.min(i, list.length - 1) + by + list.length) % list.length),
    close: () => setClosedAt(start ?? null),
  };
}

export function AppMentionList({ list, active, onHover, onPick }: { list: Toolkit[]; active: number; onHover: (i: number) => void; onPick: (a: Toolkit) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [active]);
  return (
    <div ref={ref} id={APP_LIST_ID} className="menu is-above is-left app-mentions" role="listbox" aria-label="Apps">
      {list.map((a, i) => (
        <button
          key={a.slug}
          id={appOptionId(a)}
          type="button"
          role="option"
          tabIndex={-1}
          aria-selected={i === active}
          className={`menu__item app-mentions__item${i === active ? ' is-active' : ''}`}
          onMouseDown={(e) => e.preventDefault() /* the message box keeps the caret */}
          onMouseMove={() => onHover(i)}
          onClick={() => onPick(a)}
        >
          <ToolkitLogo name={a.name} logo={a.logo} size={18} radius={4} />
          <span className="app-mentions__name">{a.name}</span>
          <span className={isUsable(a) ? 'menu__hint' : 'app-mentions__connect'}>{a.connected ? 'Connected' : a.noAuth ? 'Built in' : 'Connect'}</span>
        </button>
      ))}
    </div>
  );
}
