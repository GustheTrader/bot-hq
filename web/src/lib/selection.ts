/** The text highlighted inside `el`, as it looks on screen. A highlight that runs past `el` counts only for the part within it. */
export function highlightedIn(el: Element | null | undefined): string {
  const sel = window.getSelection();
  if (!el || !sel || sel.isCollapsed || !sel.rangeCount) return '';
  const range = sel.getRangeAt(0);
  if (!range.intersectsNode(el)) return '';
  const startsIn = el.contains(range.startContainer);
  const endsIn = el.contains(range.endContainer);
  if (startsIn && endsIn) return sel.toString();
  const part = range.cloneRange();
  if (!startsIn) part.setStart(el, 0);
  if (!endsIn) part.setEnd(el, el.childNodes.length);
  // Only a live selection keeps the line breaks between paragraphs, so narrow it for a moment and put it back.
  const { anchorNode, anchorOffset, focusNode, focusOffset } = sel;
  sel.removeAllRanges();
  sel.addRange(part);
  const text = sel.toString();
  if (anchorNode && focusNode) sel.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
  return text;
}

/** What Copy puts on the clipboard: the highlighted part of a message, or all of it when nothing real is highlighted. */
export const textToCopy = (whole: string, highlighted: string): string => (highlighted.trim() ? highlighted.replace(/^\n+|\n+$/g, '') : whole);
