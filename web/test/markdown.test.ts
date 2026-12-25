/**
 * Bot replies as HTML: code block headers, pictures that can be enlarged, and what Copy takes from a message.
 *
 * Run: npm test -w web   (tsx --test test/*.test.ts)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { codeBlock, Markdown } from '../src/components/Markdown';
import { textToCopy } from '../src/lib/selection';

const html = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));
const pre = (className: string[] | undefined, value: string): Parameters<typeof codeBlock>[0] => ({
  type: 'element', tagName: 'pre', properties: {},
  children: [{ type: 'element', tagName: 'code', properties: { className }, children: [{ type: 'text', value }] }],
});

test('a code block gives its language and its code', () => {
  assert.deepEqual(codeBlock(pre(['language-ts'], 'a\n\nb\n')), { language: 'ts', code: 'a\n\nb' });
  assert.deepEqual(codeBlock(pre(['language-ts:src/app.ts'], 'a\n')), { language: 'ts', code: 'a' });
  assert.deepEqual(codeBlock(pre(['language-js{1,3}'], 'a\n')), { language: 'js', code: 'a' });
  assert.deepEqual(codeBlock(pre(undefined, 'a\n')), { language: null, code: 'a' });
  assert.deepEqual(codeBlock(undefined), { language: null, code: '' });
});

test('code blocks get a header, inline code does not', () => {
  const block = html('```c++\nint x;\n```');
  assert.match(block, /md-code__lang">c\+\+</);
  assert.match(block, /aria-pressed="false">Wrap lines</);
  assert.match(block, /aria-label="Copy code"/);
  assert.doesNotMatch(html('some `inline` code'), /md-code/);
});

test('a picture is a button, except inside a link', () => {
  assert.match(html('![a cat](/cat.png)'), /<button[^>]*aria-label="Enlarge picture: a cat"><img[^>]*src="\/cat.png"/);
  assert.doesNotMatch(html('[![a cat](/cat.png)](https://a.com)'), /<button/);
});

test('Copy takes the highlighted part, or everything when there is none', () => {
  assert.equal(textToCopy('**all** of it', 'of it\n\n'), 'of it');
  assert.equal(textToCopy('**all** of it', '  indented'), '  indented');
  assert.equal(textToCopy('**all** of it', ''), '**all** of it');
  assert.equal(textToCopy('**all** of it', ' \n'), '**all** of it');
});
