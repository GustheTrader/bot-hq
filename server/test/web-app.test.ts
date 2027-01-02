import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import { serveWebApp } from '../src/web-app.js';

const dist = fs.mkdtempSync(path.join(process.cwd(), '.web-app-test-'));
fs.mkdirSync(path.join(dist, 'assets'));
fs.writeFileSync(path.join(dist, 'index.html'), '<title>app</title>');
fs.writeFileSync(path.join(dist, 'assets', 'page-aB_c-123.js'), 'export {}');
fs.mkdirSync(path.join(dist, 'assets', 'icons'));
fs.writeFileSync(path.join(dist, 'assets', 'icons', 'gmail.svg'), '<svg/>');
const app = new Hono();
serveWebApp(app, dist);
test.after(() => fs.rmSync(dist, { recursive: true, force: true }));

test('a file with a hash in its name may be kept for good', async () => {
  const r = await app.request('/assets/page-aB_c-123.js');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('cache-control') ?? '', /immutable/);
});

test('an icon has a fixed name, so it may not be', async () => {
  const r = await app.request('/assets/icons/gmail.svg');
  assert.equal(r.status, 200);
  assert.doesNotMatch(r.headers.get('cache-control') ?? '', /immutable/);
});

test('a page file of an older build is missing, not the app under another name', async () => {
  const r = await app.request('/assets/page-old.js');
  assert.equal(r.status, 404);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(await r.text(), /<title>/);
});

test('the app itself is always looked up again, on any path', async () => {
  for (const p of ['/', '/some/page']) {
    const r = await app.request(p);
    assert.equal(r.status, 200);
    assert.match(await r.text(), /<title>app/);
    assert.doesNotMatch(r.headers.get('cache-control') ?? '', /immutable/);
  }
});
