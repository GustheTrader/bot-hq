/**
 * Read aloud: what a markdown reply sounds like, how it is cut up for the browser's voice, and that only one
 * reply is ever being read.
 *
 * Run: npm test -w web   (tsx --test test/*.test.ts)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canReadAloud, readAloud, readingId, speakable, speechChunks, stopReading } from '../src/lib/readAloud';

test('markdown symbols are not read', () => {
  assert.equal(speakable('# Plan\n\nThis is **very *much* bold**, _soft_, ~~gone~~ and `npm test`.'), 'Plan\nThis is very much bold, soft, gone and npm test.');
  assert.equal(speakable('- one\n- [x] two\n  * three\n\n1. first\n2. second'), 'one\ntwo\nthree\n1. first\n2. second');
  assert.equal(speakable('> quoted\n> text\n\n---\n\nAfter'), 'quoted text\nAfter');
  assert.equal(speakable('snake_case_name and 2 * 3 * 4'), 'snake_case_name and 2 * 3 * 4');
});

test('soft-wrapped lines are one paragraph', () => {
  assert.equal(speakable('one\ntwo\n\nthree'), 'one two\nthree');
});

test('code blocks are skipped, closed or not', () => {
  assert.equal(speakable('Before\n```ts\nconst a = 1;\n```\nAfter'), 'Before\nAfter');
  assert.equal(speakable('Before\n````md\n```\ninner\n```\n````\nAfter'), 'Before\nAfter');
  assert.equal(speakable('Before\n~~~\nstill typing'), 'Before');
  assert.equal(speakable('```\nonly code\n```'), '');
});

test('links read as their words and bare addresses as "link"', () => {
  assert.equal(speakable('See [the docs](https://a.com/x_(y)?q=1) or https://b.com/path.'), 'See the docs or link.');
  assert.equal(speakable('<https://b.com> and **https://c.com**, ![a cat](cat.png)'), 'link and link, a cat');
  assert.equal(speakable('Fact[^1] and [ref][r]\n\n[r]: https://a.com'), 'Fact and ref');
});

test('tables read row by row without their dividers', () => {
  assert.equal(speakable('| Name | Age |\n| --- | :-: |\n| Ann | 30 |'), 'Name, Age\nAnn, 30');
});

test('chunks are sentences, never over the limit, and lose nothing', () => {
  assert.deepEqual(speechChunks('One. Two!\nThree?'), ['One. Two!', 'Three?']);
  assert.deepEqual(speechChunks('Version 3.5 is out. It works.', 20), ['Version 3.5 is out.', 'It works.']);
  const long = `${'word '.repeat(100)}end. ${'x'.repeat(400)}`;
  const chunks = speechChunks(long);
  assert.ok(chunks.every((c) => c.length > 0 && c.length <= 180));
  assert.equal(chunks.join('').replace(/\s/g, ''), long.replace(/\s/g, ''));
  assert.deepEqual(speechChunks(''), []);
});

test('one reply reads at a time, and a stopped one does not carry on', () => {
  assert.equal(canReadAloud(), false);
  class Utterance { onend?: () => void; onerror?: () => void; constructor(public text: string) {} }
  const spoken: Utterance[] = [];
  let cancels = 0;
  const speechSynthesis = { speak: (u: Utterance) => { spoken.push(u); }, cancel: () => { cancels++; } };
  Object.assign(globalThis, { window: { speechSynthesis, SpeechSynthesisUtterance: Utterance, addEventListener() {} }, SpeechSynthesisUtterance: Utterance });
  assert.equal(canReadAloud(), true);
  let failed = 0;
  const fail = () => { failed++; };

  assert.equal(readAloud('a', 'First.\n\nSecond.', fail), true);
  spoken[0].onend!();
  assert.deepEqual(spoken.map((u) => u.text), ['First.', 'Second.']);
  assert.equal(readingId(), 'a');

  readAloud('b', 'Other.', fail);
  assert.equal(readingId(), 'b');
  assert.equal(cancels, 1);
  spoken[1].onerror!(); // the interrupted one reports in late
  assert.equal(readingId(), 'b');
  assert.equal(failed, 0);

  stopReading('a'); // not the one being read
  assert.equal(readingId(), 'b');
  spoken[2].onend!();
  assert.equal(readingId(), null);

  readAloud('c', 'Again.', fail);
  spoken[3].onerror!();
  assert.equal(readingId(), null);
  assert.equal(failed, 1);
  assert.equal(readAloud('d', '```\ncode\n```', fail), false);
  assert.equal(readingId(), null);
});
