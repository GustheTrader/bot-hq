/**
 * Pull request links in chat messages: which ones get a card, and when the cards may replace the text.
 *
 * Run: npm test -w web   (tsx --test test/*.test.ts)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findPrLinks } from '../src/lib/prLinks';

const keys = (text: string) => findPrLinks(text).links.map((l) => l.key);
const PR = 'https://github.com/acme/site/pull/12';

test('finds a link in text, in markdown and before punctuation', () => {
  for (const t of [`See ${PR}.`, `[the fix](${PR})`, `(${PR})`, `<${PR}>`, `**${PR}**`, `Done:\n- ${PR}, merged`, `http://www.github.com/acme/site/pull/12`]) {
    assert.deepEqual(keys(t), ['acme/site/12'], t);
  }
  assert.deepEqual(findPrLinks(`${PR}/files?w=1`).links[0], { key: 'acme/site/12', owner: 'acme', repo: 'site', number: 12, url: PR });
});

test('ignores code', () => {
  for (const t of [`\`${PR}\``, `\`\`a \` ${PR}\`\``, `\`\`\`\n${PR}\n\`\`\``, `~~~sh\n${PR}\n~~~`, `- \`\`\`\n  ${PR}\n  \`\`\``, `\`\`\`\nnever closed ${PR}`, `\`\`\`\`\n\`\`\`\n${PR}\n\`\`\`\``]) {
    assert.deepEqual(keys(t), [], t);
  }
  assert.deepEqual(keys(`\`x\` ${PR} \`y\``), ['acme/site/12']);
  assert.deepEqual(keys(`\`\`\`\ncode\n\`\`\`\n${PR}`), ['acme/site/12']);
});

test('ignores addresses that are not a GitHub pull request', () => {
  for (const t of [
    'https://github.com/acme/site/issues/12', 'https://github.com/acme/site/pull/0', 'https://github.com/acme/site/pull/12abc',
    'https://github.com/acme/site/pull/12.diff', 'https://github.com/acme/../pull/12', 'https://github.com/-acme/site/pull/12',
    `https://github.com/${'a'.repeat(40)}/site/pull/12`, 'https://github.com.evil.test/acme/site/pull/12',
    'https://evil.test/github.com/acme/site/pull/12', `https://evil.test/?next=${PR}`, 'https://gist.github.com/acme/site/pull/12',
  ]) assert.deepEqual(keys(t), [], t);
});

test('each pull request once, three at most, in order', () => {
  const at = (n: number) => `https://github.com/acme/site/pull/${n}`;
  assert.deepEqual(keys(`${at(1)} ${at(1)}#discussion_r5 https://github.com/Acme/Site/pull/1`), ['acme/site/1']);
  const many = findPrLinks([4, 3, 2, 1].map(at).join('\n'));
  assert.deepEqual(many.links.map((l) => l.number), [4, 3, 2]);
  assert.equal(many.only, false, 'the fourth link must stay visible');
});

test('only a link: nothing else in the message, and nothing the card would lose', () => {
  for (const t of [PR, ` ${PR}/ \n`, `<${PR}>`, `${PR}\nhttps://github.com/acme/site/pull/13`]) assert.equal(findPrLinks(t).only, true, t);
  for (const t of ['', 'hello', `Done ${PR}`, `[Fix](${PR})`, `\`x\` ${PR}`, `${PR}#issuecomment-1`]) assert.equal(findPrLinks(t).only, false, t);
});
