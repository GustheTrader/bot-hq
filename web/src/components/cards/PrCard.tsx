import { useEffect, useLayoutEffect, useReducer, useRef, type ReactNode } from 'react';
import type { PrSummary } from '@shared/pr-types';
import type { PrLink } from '../../lib/prLinks';
import { knownPr, loadPr } from '../../lib/prs';
import '../../styles/pr-card.css';

const STATUS: Record<PrSummary['status'], string> = { open: 'Open', draft: 'Draft', merged: 'Merged', closed: 'Closed' };

/** One pull request. While it loads the card has its final height and already works as a link. */
function PrCard({ link, pr }: { link: PrLink; pr: PrSummary | undefined }) {
  const name = `${link.owner}/${link.repo} #${link.number}`;
  return (
    <a className="card pr-card" href={link.url} target="_blank" rel="noreferrer noopener" title={pr?.title ?? name} aria-busy={!pr}>
      <span className="pr-card__top">
        <span className="pr-card__title">{pr?.title ?? 'Pull request'}</span>
        {pr && <span className={`pr-card__status is-${pr.status}`}>{STATUS[pr.status]}</span>}
      </span>
      <span className="pr-card__line">{name}{pr?.author && ` · ${pr.author}`}</span>
      {pr && (
        <span className="pr-card__foot">
          <span className="pr-card__line">{pr.base} ← {pr.head}</span>
          <span className="pr-card__lines">
            <span className="is-added">+{pr.additions.toLocaleString()}</span>{' '}
            <span className="is-removed">−{pr.deletions.toLocaleString()}</span>
          </span>
        </span>
      )}
    </a>
  );
}

/**
 * A message that links pull requests. `children` draws it around the cards (null when none can be shown) and is told
 * whether the cards replace the text. Pull requests are fetched when the message is first on screen, so opening a
 * long chat does not ask GitHub about all of it. `onResize` hears when an answer changed the message's height.
 */
export function WithPrCards({ links, only, side, onResize, children }: {
  links: PrLink[]; only: boolean; side: 'left' | 'right';
  onResize: (el: HTMLElement, by: number) => void;
  children: (cards: ReactNode, replaceText: boolean) => ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const heightBefore = useRef<number | null>(null);
  const [, redraw] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    const el = ref.current!;
    let gone = false;
    const seen = new IntersectionObserver((hits) => {
      if (!hits.some((h) => h.isIntersecting)) return;
      seen.disconnect();
      for (const l of links) void loadPr(l).then(() => { if (!gone) { heightBefore.current = el.offsetHeight; redraw(); } });
    });
    seen.observe(el);
    return () => { gone = true; seen.disconnect(); };
  }, [links]);

  useLayoutEffect(() => {
    const before = heightBefore.current;
    heightBefore.current = null;
    const by = before === null ? 0 : ref.current!.offsetHeight - before;
    if (by) onResize(ref.current!, by);
  });

  const shown = links.filter((l) => knownPr(l) !== null);
  const cards = shown.length ? <div className="pr-cards">{shown.map((l) => <PrCard key={l.key} link={l} pr={knownPr(l) ?? undefined} />)}</div> : null;
  // One that cannot be read leaves its link, so the text stays.
  return <div ref={ref} className={`pr-message is-${side}`}>{children(cards, only && shown.length === links.length)}</div>;
}
