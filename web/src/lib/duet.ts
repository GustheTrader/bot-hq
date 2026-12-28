/** Claude Duet on the web. It runs on each person's own Claude account, so everyone signs in there as themselves. */
export const DUET_URL = 'https://claude.ai/duet';

/**
 * Opens Claude Duet in a window of its own, beside Bot HQ. False when the browser blocked it: the link that was
 * clicked then opens a tab as usual. The page gets no handle on Bot HQ's window.
 */
export function popOutDuet(open: typeof window.open = window.open.bind(window)): boolean {
  const w = open('', 'bothq-claude-duet', 'popup,width=1100,height=860');
  if (!w) return false;
  try {
    // Blank only when it was just opened; one already showing Duet refuses to be read, and keeps its place.
    if (w.location.href === 'about:blank') { w.opener = null; w.location.replace(DUET_URL); }
  } catch { /* already on Duet */ }
  w.focus();
  return true;
}
