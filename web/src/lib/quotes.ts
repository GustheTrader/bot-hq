/** Text picked from the chat with "Add to chat", waiting above the message box. */
export const MAX_QUOTE = 2000;
export const MAX_QUOTES = 5;

/** One quote, tidied: no blank edges, at most two line breaks in a row, and cut at MAX_QUOTE characters. */
export function cleanQuote(raw: string): string {
  const text = raw.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/\n(?:[ \t]*\n)+/g, '\n\n').replace(/^(?:[ \t]*\n)+/, '').trimEnd();
  // The second replace drops half an emoji left at the cut.
  return text.length > MAX_QUOTE ? `${text.slice(0, MAX_QUOTE - 1).replace(/[\ud800-\udbff]$/, '').trimEnd()}…` : text;
}

/** Adds a quote; the same text twice stays one quote. `full` when there is no room for another. */
export function addQuote(quotes: string[], raw: string): { quotes: string[]; full: boolean } {
  const text = cleanQuote(raw);
  if (!text.trim() || quotes.includes(text)) return { quotes, full: false };
  return quotes.length >= MAX_QUOTES ? { quotes, full: true } : { quotes: [...quotes, text], full: false };
}

/** The message as it is sent: each quote as a markdown quote, then what was typed. */
export function withQuotes(quotes: string[], text: string): string {
  const blocks = quotes.map((q) => q.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n'));
  return [...blocks, text.trim()].filter(Boolean).join('\n\n');
}

interface Box { top: number; bottom: number; left: number; right: number }

/** Where the "Add to chat" button goes: above the selection, below it without room, or null once scrolled out of view. */
export function buttonSpot(sel: Box, pane: Box, size: { width: number; height: number }): { left: number; top: number } | null {
  if (sel.bottom <= pane.top || sel.top >= pane.bottom) return null;
  const gap = 6;
  const left = Math.max(pane.left + gap, Math.min((sel.left + sel.right - size.width) / 2, pane.right - size.width - gap));
  const above = sel.top - size.height - gap;
  const top = above >= pane.top ? above : Math.min(sel.bottom + gap, pane.bottom - size.height - gap);
  return { left, top };
}
