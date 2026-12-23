import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { buttonSpot } from '../lib/quotes';
import { Icon } from './Icon';

const SIZE = { width: 112, height: 30 };
/** The chat's header floats over the top of the transcript. */
const HEADER = 60;

/**
 * The text selected inside chat messages, or '' without any. A selection often runs past the message it was meant for
 * (a triple click ends in the next block), so each message gives only its own part: no times, names or buttons.
 */
export function selectedChatText(): string {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return '';
  const range = sel.getRangeAt(0);
  const parts: string[] = [];
  for (const el of document.querySelectorAll('.transcript .bubble > :first-child')) {
    if (!range.intersectsNode(el)) continue;
    const from = el.contains(range.startContainer);
    const to = el.contains(range.endContainer);
    // The selection's own text keeps line breaks and table cells apart; a cut-down range cannot.
    if (from && to) return sel.toString().trim() ? sel.toString() : '';
    const part = document.createRange();
    part.selectNodeContents(el);
    if (from) part.setStart(range.startContainer, range.startOffset);
    if (to) part.setEnd(range.endContainer, range.endOffset);
    if (part.toString().trim()) parts.push(part.toString());
  }
  return parts.join('\n\n');
}

function spot() {
  const pane = document.querySelector('.transcript')?.getBoundingClientRect();
  if (!pane || !selectedChatText()) return null;
  const at = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
  return buttonSpot(at, { top: pane.top + HEADER, bottom: pane.bottom, left: pane.left, right: pane.right }, SIZE);
}

/** A small button by the text selected in the chat, once the pointer is let go. */
export function AddToChat({ onAdd }: { onAdd: (text: string) => void }) {
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  useEffect(() => {
    let held = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => { if (!held) setAt(spot()); };
    const down = (e: PointerEvent) => {
      if ((e.target as Element | null)?.closest?.('.add-to-chat')) return;
      held = true;
      setAt(null);
    };
    // A click clears the old selection only after the pointer is up.
    const up = () => { held = false; clearTimeout(timer); timer = setTimeout(update); };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('pointerup', up, true);
    document.addEventListener('pointercancel', up, true);
    document.addEventListener('selectionchange', update);
    document.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('pointerup', up, true);
      document.removeEventListener('pointercancel', up, true);
      document.removeEventListener('selectionchange', update);
      document.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
    };
  }, []);
  if (!at) return null;
  return createPortal(
    <button
      type="button"
      className="add-to-chat"
      style={{ ...at, ...SIZE }}
      title="Add to chat (Ctrl or ⌘ L)"
      onMouseDown={(e) => e.preventDefault() /* keeps the selection */}
      onClick={() => { onAdd(selectedChatText()); setAt(null); }}
    >
      <Icon name="plus" size={12} opacity={0.7} />
      Add to chat
    </button>,
    document.body,
  );
}
