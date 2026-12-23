type Key = Pick<KeyboardEvent, 'key' | 'isComposing' | 'keyCode'>;
type ModKey = Key & Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>;

/** A key that belongs to an input method (Japanese, Chinese…). Safari reports the last one only as key code 229. */
export const isImeKey = (e: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>) => e.isComposing || e.keyCode === 229;

/** ⌘L / Ctrl+L. Not Ctrl+Alt, which is how AltGr letters arrive on Windows. */
export const isQuoteShortcut = (e: ModKey) => (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && !isImeKey(e) && e.key.toLowerCase() === 'l';

/** Full-window layers: the chat underneath leaves its shortcuts alone while one is open. */
export const OVERLAYS = '.modal-root, [role="dialog"]';
/** What Escape closes (or, for a dictation, cancels) before the details sidebar. */
export const ESC_FIRST = `${OVERLAYS}, [role="menu"], [role="listbox"], .composer__btn.is-recording`;

/** Whether this key press closes the details sidebar. `blocked`: something in ESC_FIRST was open when it was pressed. */
export const escClosesDetails = (e: Key & Pick<KeyboardEvent, 'repeat' | 'defaultPrevented'>, blocked: boolean) =>
  e.key === 'Escape' && !blocked && !e.repeat && !e.defaultPrevented && !isImeKey(e);
