import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Toolkit } from '@shared/types';
import { fileKind, fileSize, isPicture, MAX_FILE_BYTES, MAX_FILES, pastedFiles, pickFiles, withFiles } from '../src/lib/attachments';
import { applyMention, loadMentionApps, matchApps, mentionable, mentionToken } from '../src/lib/appMentions';
import { escClosesDetails, isImeKey, isQuoteShortcut } from '../src/lib/keys';
import { dropFiles, setFiles } from '../src/lib/messageFiles';
import { useStore } from '../src/store';
import { addQuote, buttonSpot, cleanQuote, MAX_QUOTE, MAX_QUOTES, withQuotes } from '../src/lib/quotes';

const app = (name: string, more: Partial<Toolkit> = {}): Toolkit => ({ slug: name.toLowerCase().replace(/\s/g, ''), name, categories: [], managedAuth: true, noAuth: false, connected: false, ...more });
const names = (l: Toolkit[]) => l.map((a) => a.name);

test('quotes go out as markdown quotes above the message', () => {
  assert.equal(withQuotes([], '  hello '), 'hello');
  assert.equal(withQuotes(['one\n\ntwo', 'three'], 'why?'), '> one\n>\n> two\n\n> three\n\nwhy?');
  assert.equal(withQuotes(['one'], '  '), '> one');
  assert.equal(withQuotes([], '  '), '');
});

test('a quote is tidied and cut to a sensible length, never through an emoji', () => {
  assert.equal(cleanQuote('\n  \n a\r\n\r\n \n\n  b  \n'), ' a\n\n  b');
  assert.equal(cleanQuote('x'.repeat(MAX_QUOTE)).length, MAX_QUOTE);
  const long = cleanQuote('x'.repeat(MAX_QUOTE - 2) + '😀😀');
  assert.equal(long, `${'x'.repeat(MAX_QUOTE - 2)}…`);
});

test('adding quotes: blanks and repeats are ignored, and there is a limit', () => {
  assert.deepEqual(addQuote(['a'], ' \n '), { quotes: ['a'], full: false });
  assert.deepEqual(addQuote(['a'], 'a\n'), { quotes: ['a'], full: false });
  assert.deepEqual(addQuote(['a'], 'b'), { quotes: ['a', 'b'], full: false });
  const many = Array.from({ length: MAX_QUOTES }, (_, i) => `q${i}`);
  assert.deepEqual(addQuote(many, 'one more'), { quotes: many, full: true });
});

test('the button sits above the selection, below without room, inside the pane, and hides once scrolled away', () => {
  const pane = { top: 60, bottom: 600, left: 200, right: 800 };
  const size = { width: 100, height: 30 };
  assert.deepEqual(buttonSpot({ top: 200, bottom: 220, left: 300, right: 500 }, pane, size), { left: 350, top: 164 });
  assert.deepEqual(buttonSpot({ top: 70, bottom: 90, left: 200, right: 220 }, pane, size), { left: 206, top: 96 });
  assert.deepEqual(buttonSpot({ top: 0, bottom: 900, left: 780, right: 800 }, pane, size), { left: 694, top: 564 });
  assert.equal(buttonSpot({ top: 10, bottom: 50, left: 300, right: 500 }, pane, size), null);
  assert.equal(buttonSpot({ top: 610, bottom: 650, left: 300, right: 500 }, pane, size), null);
});

test('an @ word counts at the start or after a space, not in an email address', () => {
  assert.deepEqual(mentionToken('@gm', 3), { start: 0, query: 'gm' });
  assert.deepEqual(mentionToken('ask @gm now', 7), { start: 4, query: 'gm' });
  assert.deepEqual(mentionToken('hi\n@', 4), { start: 3, query: '' });
  assert.equal(mentionToken('me@gmail', 8), null);
  assert.equal(mentionToken('@gmail and', 10), null);
  assert.equal(mentionToken('@gm', 0), null);
});

test('apps: connected first, others only from the start of a word, nothing to connect for a bare @', () => {
  const all = [app('Google Sheets'), app('Gmail', { connected: true }), app('Bigmailer'), app('Hotmail', { connected: true }), app('Mailchimp'), app('Search', { noAuth: true })];
  assert.deepEqual(names(matchApps(all, 'mail')), ['Gmail', 'Hotmail', 'Mailchimp']);
  assert.deepEqual(names(matchApps(all, 'SHE')), ['Google Sheets']);
  assert.deepEqual(names(matchApps(all, '')), ['Gmail', 'Hotmail']);
  assert.deepEqual(matchApps(all, 'zzz'), []);
  assert.deepEqual(matchApps([], 'gmail'), []);
  assert.equal(matchApps(Array.from({ length: 30 }, (_, i) => app(`App ${i}`)), 'app').length, 8);
});

test('picking an app swaps the typed word and leaves one space after it', () => {
  assert.deepEqual(applyMention('ask @gm', 4, 7, 'Gmail'), { text: 'ask @Gmail ', caret: 11 });
  assert.deepEqual(applyMention('ask @gm now', 4, 7, 'Gmail'), { text: 'ask @Gmail now', caret: 11 });
});

test('the app list is fetched once, again after a connection changed or a failure, and is empty when apps are off', async () => {
  assert.deepEqual(names(mentionable({ apps: [app('Slack'), app('Rare')], connectedApps: [app('Rare', { connected: true })] })), ['Rare', 'Slack']);
  const real = globalThis.fetch;
  let calls = 0;
  let status = 500;
  globalThis.fetch = (async () => { calls++; return new Response(JSON.stringify({ apps: [], connected: [], connectedApps: [], categories: [], total: 0, disabled: 'off' }), { status }); }) as typeof fetch;
  try {
    await assert.rejects(loadMentionApps(1));
    status = 200;
    assert.deepEqual(await loadMentionApps(1), []);
    await loadMentionApps(1);
    assert.equal(calls, 2);
    await loadMentionApps(2);
    assert.equal(calls, 3);
  } finally { globalThis.fetch = real; }
});

test('keys: input methods keep theirs, Ctrl or Cmd L quotes, Esc closes the sidebar only when nothing else is open', () => {
  const key = (k: string, more: object = {}) => ({ key: k, isComposing: false, keyCode: 0, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, defaultPrevented: false, ...more });
  assert.equal(isImeKey(key('Enter')), false);
  assert.equal(isImeKey(key('Enter', { isComposing: true })), true);
  assert.equal(isImeKey(key('Enter', { keyCode: 229 })), true);
  assert.equal(isQuoteShortcut(key('l', { ctrlKey: true })), true);
  assert.equal(isQuoteShortcut(key('L', { metaKey: true })), true);
  assert.equal(isQuoteShortcut(key('l')), false);
  assert.equal(isQuoteShortcut(key('l', { ctrlKey: true, altKey: true })), false);
  assert.equal(escClosesDetails(key('Escape'), false), true);
  assert.equal(escClosesDetails(key('Escape'), true), false);
  for (const more of [{ isComposing: true }, { repeat: true }, { defaultPrevented: true }]) assert.equal(escClosesDetails(key('Escape', more), false), false);
});

test('files: only as many as fit, none over the limit, and it says why', () => {
  const file = (name: string, size = 1) => ({ name, size });
  const many = Array.from({ length: MAX_FILES + 2 }, (_, i) => file(`${i}.png`));
  assert.deepEqual(pickFiles([file('a.png')], 0), { take: [file('a.png')], note: null });
  assert.equal(pickFiles(many, 0).take.length, MAX_FILES);
  assert.match(pickFiles(many, MAX_FILES - 1).note!, /up to 10 files/);
  assert.equal(pickFiles(many, MAX_FILES).take.length, 0);
  const r = pickFiles([file('film.mov', MAX_FILE_BYTES + 1), file('ok.pdf', MAX_FILE_BYTES)], 0);
  assert.deepEqual([r.take.map((f) => f.name), r.note], [['ok.pdf'], 'film.mov is over 25 MB.']);
});

test('pasting: a copied picture is a file, copied text or table cells stay text', () => {
  const clip = (text: string) => ({ files: ['shot.png'], getData: (t: string) => (t === 'text/plain' ? text : '') });
  assert.deepEqual(pastedFiles(clip('')), ['shot.png']);
  assert.deepEqual(pastedFiles(clip('A1\tB1')), []);
});

test('the message says where the files are, after what was typed', () => {
  assert.equal(withFiles(' hello ', []), 'hello');
  assert.equal(withFiles('', ['uploads/a.png']), 'I uploaded a file to your Library: uploads/a.png');
  assert.equal(withFiles('Look', ['uploads/a.png', 'uploads/b.pdf']), 'Look\n\nI uploaded files to your Library:\n- uploads/a.png\n- uploads/b.pdf');
});

test('files are named by their ending and size', () => {
  assert.deepEqual(['plan.pdf', 'a.b.docx', 'Makefile', 'x.'].map(fileKind), ['PDF', 'DOCX', 'FILE', 'FILE']);
  assert.deepEqual([fileSize(10), fileSize(2048), fileSize(1.5 * 1024 * 1024)], ['1 KB', '2 KB', '1.5 MB']);
  assert.deepEqual(['image/png', 'image/heic', 'application/pdf'].map(isPicture), [true, false, false]);
});

test('files on a message: taken off one by one or all, and never kept for a bot that is gone', () => {
  const freed: string[] = [];
  const real = URL.revokeObjectURL;
  URL.revokeObjectURL = (u) => { freed.push(u); };
  try {
    const kept = () => useStore.getState().attachments;
    setFiles('a', () => [{ id: '1', name: 'x.png', size: 1, preview: 'blob:1' }, { id: '2', name: 'y.pdf', size: 1 }]);
    dropFiles('a', ['1']);
    assert.deepEqual([kept().a!.map((f) => f.id), freed], [['2'], ['blob:1']]);
    dropFiles('a');
    setFiles('a', (now) => now.map((f) => ({ ...f, path: 'uploads/late.png' })));
    assert.deepEqual(kept(), {});
  } finally { URL.revokeObjectURL = real; }
});
