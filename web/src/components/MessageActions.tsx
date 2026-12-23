import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { api } from '../lib/api';
import { canReadAloud, onReadingChange, readAloud, readingId, stopReading } from '../lib/readAloud';
import { highlightedIn, textToCopy } from '../lib/selection';
import { canShareNatively, copyText, downloadText, fileNameFor, shareNatively } from '../lib/share';
import { displayName, useStore } from '../store';
import { Icon } from './Icon';
import { Menu, type MenuItem } from './Menu';

/**
 * Copy, save or pass on one message: shown under a bubble on hover (always on touch screens).
 * Copy takes the part of the message that is highlighted, if any. Bot replies can also be read aloud.
 * Forward sends the text to another of your bots (or a team) as a new message, saying where it came from.
 */
export function MessageActions({ text, botId, author, isReply = false }: { text: string; botId: string; author: string; isReply?: boolean }) {
  const [menu, setMenu] = useState<'share' | 'forward' | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const bots = useStore((s) => s.bots);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const anchor = useRef<HTMLSpanElement>(null);
  const [placement, setPlacement] = useState<'above' | 'below'>('above');
  const [align, setAlign] = useState<'left' | 'right'>('left');
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const root = useRef<HTMLSpanElement>(null);
  const highlighted = useRef('');
  const id = useId();
  const reading = useSyncExternalStore(onReadingChange, readingId) === id;
  // Switching chats can reuse this component for another bot's message, so that stops the reading too.
  useEffect(() => () => stopReading(id), [id, botId, text]);
  const say = (t: string) => {
    if (timer.current) clearTimeout(timer.current);
    setNote(t);
    timer.current = setTimeout(() => setNote(null), 1800);
  };
  // The transcript scrolls (and clips), so the menu opens below the message when there is no room above it, and
  // grows toward the side with more room (bot replies end at the transcript's right edge).
  const open = () => {
    const el = anchor.current;
    const pane = el?.closest('.transcript')?.getBoundingClientRect();
    const at = el?.getBoundingClientRect();
    setPlacement(pane && at && at.top - pane.top < 220 && pane.bottom - at.bottom > at.top - pane.top ? 'below' : 'above');
    // Toward whichever side has more room, so a wide menu (long bot names) fits too.
    setAlign(pane && at && pane.right - at.left < at.right - pane.left ? 'right' : 'left');
    setMenu('share');
  };
  // Pressing a button can clear the highlight before the click arrives, so it is noted as the press starts, and kept
  // while the menu is open.
  const noteHighlight = () => {
    const now = highlightedIn(root.current?.closest('.bubble-wrap')?.querySelector('.bubble'));
    highlighted.current = now || (menu ? highlighted.current : '');
  };
  const copy = async () => say((await copyText(textToCopy(text, highlighted.current))) ? 'Copied' : 'Couldn’t copy');
  const read = () => { if (!readAloud(id, text, () => say('Couldn’t read it aloud'))) say('Nothing to read aloud'); };
  const others = bots.filter((b) => b.id !== botId);
  const forward = async (toId: string, toName: string) => {
    setMenu(null);
    try {
      await api.send(toId, `Forwarded from ${author}:\n\n${text}`);
      say(`Sent to ${toName}`);
    } catch (e) { say(`Couldn’t send: ${(e as Error).message}`); }
  };
  const shareItems: MenuItem[] = [
    { label: 'Copy text', onSelect: () => { setMenu(null); void copy(); } },
    ...(isReply && canReadAloud() ? [reading ? { label: 'Stop reading', onSelect: () => stopReading(id) } : { label: 'Read aloud', onSelect: read }] : []),
    { label: 'Download as Markdown', onSelect: () => { setMenu(null); downloadText(text, fileNameFor(text)); say('Downloaded'); } },
    ...(others.length ? [{ label: 'Forward to a bot…', onSelect: () => setMenu('forward') }] : []),
    ...(canShareNatively() ? [{ label: 'Share…', hint: 'Mail, messages, other apps', onSelect: () => { setMenu(null); void shareNatively(`From ${author}`, text).then((r) => { if (r === 'failed') say('Couldn’t share'); }); } }] : []),
  ];
  return (
    <span className="msg-actions" ref={root} onPointerDownCapture={noteHighlight} onKeyDownCapture={noteHighlight}>
      <button type="button" className="msg-actions__btn" onClick={copy} aria-label="Copy message" title="Copy">
        <Icon name={note === 'Copied' ? 'check' : 'copy'} size={12} opacity={0.6} />
      </button>
      <span className="msg-actions__anchor" ref={anchor}>
        <button type="button" className="msg-actions__btn" onClick={() => (menu ? setMenu(null) : open())} aria-label="Share message" aria-expanded={!!menu} title="Share">
          <Icon name="share" size={12} opacity={0.6} />
        </button>
        {menu === 'share' && <Menu items={shareItems} onClose={() => setMenu(null)} align={align} placement={placement} ignoreAnchor />}
        {menu === 'forward' && (
          <Menu
            items={others.map((b) => ({ key: b.id, label: displayName(b), hint: b.kind === 'team' ? 'Team' : undefined, onSelect: () => void forward(b.id, displayName(b)) }))}
            onClose={() => setMenu(null)} align={align} placement={placement} ignoreAnchor
          />
        )}
      </span>
      {note && <span className="msg-actions__note" role="status">{note}</span>}
    </span>
  );
}
