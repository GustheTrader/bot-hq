/** Reading a bot's reply out loud with the browser's own voice. One reply at a time, across the whole app. */

/** One paragraph of markdown as it should sound: no symbols, and "link" where a web address was. */
function spokenInline(text: string): string {
  return text
    .replace(/\\([\\`*_~#|])/g, '')
    .replace(/(`+)(.+?)\1/g, '$2')
    .replace(/!?\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, '$1')
    .replace(/\[\^[^\]]+\]/g, '')
    .replace(/!?\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/<?\b(?:https?:\/\/|www\.)[^\s<>]*[^\s<>.,;:!?)\]}'"*_~|]\/?>?/gi, 'link')
    .replace(/<\/?[a-z][^>]*>/gi, ' ')
    .replace(/\*\*(\S(?:.*?\S)?)\*\*/g, '$1')
    .replace(/\*(\S(?:.*?\S)?)\*/g, '$1')
    .replace(/~~(\S(?:.*?\S)?)~~/g, '$1')
    // Underscores only at word edges, so snake_case names stay whole.
    .replace(/(^|[^\w])_{1,3}(\S(?:.*?\S)?)_{1,3}(?!\w)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The prose of a markdown message, one line per paragraph, heading, list item or table row. Code blocks are left out. */
export function speakable(markdown: string): string {
  const blocks: string[] = [];
  let fence: string | null = null;
  let joins = false; // whether the next plain line carries on the paragraph above it
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.replace(/^(?:\s*>)+/, '').trim();
    if (fence) {
      // A fence closes on the same mark, at least as long, with nothing after it.
      if (/^(`+|~+)$/.test(line) && line.startsWith(fence)) fence = null;
      continue;
    }
    const opens = /^(?:[-*+]\s+|\d{1,3}[.)]\s+)?(`{3,}|~{3,})[^`]*$/.exec(line);
    if (opens) { fence = opens[1]; joins = false; continue; }
    // Blank lines, rules, heading underlines, table dividers and link definitions are all silent.
    if (!line || /^([-*_])(\s*\1){2,}$/.test(line) || /^[=|:\s-]+$/.test(line) || /^\[[^\]^]+\]:\s*\S+/.test(line)) { joins = false; continue; }
    const marker = /^(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?)/.exec(line);
    const row = line.startsWith('|');
    if (row) blocks.push(line.replace(/^\||\|$/g, '').split('|').map((c) => c.trim()).filter(Boolean).join(', '));
    else if (marker) blocks.push(line.slice(marker[0].length).replace(marker[0].startsWith('#') ? /\s+#+$/ : /$^/, ''));
    else if (joins && !/^\d{1,3}[.)]\s/.test(line)) blocks[blocks.length - 1] += ` ${line}`;
    else blocks.push(line);
    joins = !row && !line.startsWith('#');
  }
  return blocks.map(spokenInline).filter((b) => /[\p{L}\p{N}]/u.test(b)).join('\n');
}

/**
 * Splits prose into pieces short enough to be spoken whole (Chrome goes silent partway through a long one): whole
 * sentences where they fit, otherwise at a comma or a space. Paragraphs are never joined, which leaves a pause.
 */
export function speechChunks(text: string, max = 180): string[] {
  const out: string[] = [];
  for (const block of text.split('\n')) {
    let held = '';
    const flush = () => { if (held) out.push(held); held = ''; };
    const sentences = block.replace(/([.!?…]["'”’)\]]*)\s+/g, '$1\n').replace(/([。！？])/g, '$1\n').split('\n');
    for (let rest of sentences.map((s) => s.trim())) {
      if (!rest) continue;
      if (held && held.length + 1 + rest.length > max) flush();
      while (rest.length > max) {
        const head = rest.slice(0, max);
        const comma = Math.max(head.lastIndexOf(', '), head.lastIndexOf('; '), head.lastIndexOf(': ')) + 1;
        const at = comma > max / 3 ? comma : head.lastIndexOf(' ') > 0 ? head.lastIndexOf(' ') : max;
        out.push(rest.slice(0, at));
        rest = rest.slice(at).trim();
      }
      held = held ? `${held} ${rest}` : rest;
    }
    flush();
  }
  return out;
}

export const canReadAloud = () => typeof window !== 'undefined' && 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window;

/** The reply being read. `utterance` is held because browsers can drop an unreferenced one before its end event. */
let reading: { id: string; utterance?: SpeechSynthesisUtterance } | null = null;
const listeners = new Set<() => void>();
const setReading = (next: typeof reading) => { reading = next; listeners.forEach((l) => l()); };

export const readingId = () => reading?.id ?? null;
export const onReadingChange = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** Stops the reply with this id if it is the one being read; without an id, whichever it is. */
export function stopReading(id?: string): void {
  if (!reading || (id !== undefined && reading.id !== id)) return;
  setReading(null);
  window.speechSynthesis.cancel();
}

/** Some browsers keep talking after the page is reloaded or left. */
const onLeave = () => stopReading();

/** Reads a reply from the start, in place of any other. False when it holds nothing to read (only code, say). */
export function readAloud(id: string, markdown: string, onFail: () => void): boolean {
  const chunks = speechChunks(speakable(markdown));
  stopReading();
  if (!chunks.length) return false;
  const mine: NonNullable<typeof reading> = { id };
  const next = () => {
    // A stopped or replaced reading still gets its last event; it must not carry on.
    if (reading !== mine) return;
    const text = chunks.shift();
    if (text === undefined) { setReading(null); return; }
    const u = new SpeechSynthesisUtterance(text);
    u.onend = next;
    u.onerror = () => { if (reading === mine) { stopReading(); onFail(); } };
    mine.utterance = u;
    window.speechSynthesis.speak(u);
  };
  window.addEventListener('pagehide', onLeave);
  setReading(mine);
  next();
  return true;
}
