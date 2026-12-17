/**
 * Settings → Avatars and Personas: what is stored, what is refused, and that one workspace never sees or changes
 * another's. Image generation is checked against a fake Cloudflare answer; no real request is made.
 *
 * Run: npm test -w server   (tsx --test test/*.test.ts)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'avatars-test-'));
process.env.HOME = tmp;
process.env.HERMES_HOME_PRIMARY = path.join(tmp, '.hermes');
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.DB_PATH = path.join(tmp, 'test.db');
delete process.env.CLOUDFLARE_AI_ACCOUNT_ID; delete process.env.CLOUDFLARE_AI_TOKEN;

const { db, now } = await import('../src/db.js');
const A = await import('../src/routes-avatars.js');
const { createSession } = await import('../src/lib/auth.js');
const { Hono } = await import('hono');

const app = new Hono();
app.route('/api/avatars', A.avatarsApi);
app.route('/api/personas', A.personasApi);

for (const id of ['usr_a', 'usr_b']) db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.com`, id, now());
const signIn = new Hono();
signIn.get('/:id', (c) => { createSession(c, c.req.param('id')); return c.text('ok'); });
const cookieFor = async (id: string) => (await signIn.request(`/${id}`)).headers.get('set-cookie')!.split(';')[0];
const A_COOKIE = await cookieFor('usr_a');
const B_COOKIE = await cookieFor('usr_b');

const call = (cookie: string, method: string, url: string, body?: unknown) => app.request(url, {
  method, headers: { cookie, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
});
/** A tiny but valid-looking JPEG data URL (the server checks the shape, not the pixels). */
const JPEG = `data:image/jpeg;base64,/9j/${'A'.repeat(200)}`;

test('signed out: every route refuses', async () => {
  for (const url of ['/api/avatars', '/api/personas']) assert.equal((await app.request(url)).status, 401);
});

test('an avatar is saved, listed for its workspace only, and deleted', async () => {
  const saved = await call(A_COOKIE, 'POST', '/api/avatars', { name: 'Nova', image: JPEG });
  assert.equal(saved.status, 200);
  const { avatar } = await saved.json() as { avatar: { id: string; name: string } };
  assert.equal(avatar.name, 'Nova');

  const mine = await (await call(A_COOKIE, 'GET', '/api/avatars')).json() as { avatars: { id: string }[]; generate: { available: boolean } };
  assert.deepEqual(mine.avatars.map((a) => a.id), [avatar.id]);
  assert.equal(mine.generate.available, false, 'no Cloudflare key set: generation shows as off');
  const theirs = await (await call(B_COOKIE, 'GET', '/api/avatars')).json() as { avatars: unknown[] };
  assert.deepEqual(theirs.avatars, []);

  assert.equal((await call(B_COOKIE, 'DELETE', `/api/avatars/${avatar.id}`)).status, 404, 'another workspace cannot delete it');
  assert.equal((await call(A_COOKIE, 'DELETE', `/api/avatars/${avatar.id}`)).status, 200);
});

test('an avatar must be a small JPEG data URL', async () => {
  for (const image of ['data:image/png;base64,iVBOR', 'https://example.com/a.jpg', `data:image/jpeg;base64,/9j/${'A'.repeat(200_000)}`, 42]) {
    assert.equal((await call(A_COOKIE, 'POST', '/api/avatars', { name: 'x', image })).status, 400, String(image).slice(0, 30));
  }
  assert.equal((await app.request('/api/avatars', { method: 'POST', headers: { cookie: A_COOKIE }, body: '{not json' })).status, 400);
});

test('a persona keeps its look, personality and voice', async () => {
  const res = await call(A_COOKIE, 'POST', '/api/personas', {
    name: '  Nova  ', label: 'Cosmic Navigator', description: 'Charts a course through big projects.',
    instructions: 'Speak calmly. Use space metaphors sparingly.', avatarImage: 'preset:59', voice: 'luna', voiceSpeed: 1.15, voiceLanguage: 'en',
  });
  assert.equal(res.status, 200);
  const { persona } = await res.json() as { persona: Record<string, unknown> };
  assert.equal(persona.name, 'Nova', 'trimmed');
  assert.equal(persona.avatarImage, 'preset:59');
  assert.equal(persona.voiceSpeed, 1.15);

  const patched = await call(A_COOKIE, 'PATCH', `/api/personas/${persona.id}`, { label: 'Star Guide', voice: null });
  const after = (await patched.json() as { persona: Record<string, unknown> }).persona;
  assert.equal(after.label, 'Star Guide');
  assert.equal(after.voice, null);
  assert.equal(after.instructions, 'Speak calmly. Use space metaphors sparingly.', 'fields not sent are kept');

  assert.equal((await call(B_COOKIE, 'PATCH', `/api/personas/${persona.id}`, { name: 'Taken' })).status, 404);
  assert.equal((await call(B_COOKIE, 'DELETE', `/api/personas/${persona.id}`)).status, 404);
  const list = await (await call(A_COOKIE, 'GET', '/api/personas')).json() as { personas: unknown[] };
  assert.equal(list.personas.length, 1);
});

test('a persona is refused when a field is wrong', async () => {
  const bad: Record<string, unknown>[] = [
    {},
    { name: '   ' },
    { name: 'x'.repeat(61) },
    { name: 'A', avatarImage: 'preset:99999' },
    { name: 'A', avatarImage: 'https://example.com/a.png' },
    { name: 'A', voice: 'rm -rf' },
    { name: 'A', voiceSpeed: 9 },
    { name: 'A', voiceLanguage: 'english please' },
    { name: 'A', instructions: 'x'.repeat(8001) },
  ];
  for (const body of bad) assert.equal((await call(A_COOKIE, 'POST', '/api/personas', body)).status, 400, JSON.stringify(body).slice(0, 60));
});

test('generation is off without a key, and asks for a description', async () => {
  assert.equal((await call(A_COOKIE, 'POST', '/api/avatars/generate', { prompt: '' })).status, 400);
  assert.equal((await call(A_COOKIE, 'POST', '/api/avatars/generate', { prompt: 'a star pilot' })).status, 503);
});

test('the prompt adds the chosen style and keeps the avatar framing', () => {
  const p = A.avatarPrompt('a calm star pilot', 'cosmic');
  assert.match(p, /a calm star pilot/);
  assert.match(p, /deep space/);
  assert.match(p, /no text/);
  assert.doesNotMatch(A.avatarPrompt('x', 'not-a-style'), /undefined/);
});

test('drawing calls Workers AI and returns a JPEG data URL; a bad answer is an error', async () => {
  process.env.CLOUDFLARE_AI_ACCOUNT_ID = 'acct123'; process.env.CLOUDFLARE_AI_TOKEN = 'tok456';
  try {
    let seen: { url: string; auth: string; body: { prompt: string; steps: number } } | null = null;
    const ok = (async (url: string, init: RequestInit) => {
      seen = { url, auth: (init.headers as Record<string, string>).Authorization, body: JSON.parse(String(init.body)) };
      return new Response(JSON.stringify({ success: true, result: { image: `/9j/${'B'.repeat(40)}` } }), { status: 200 });
    }) as unknown as typeof fetch;
    const image = await A.drawAvatar('a nebula oracle', 'cosmic', ok);
    assert.equal(image, `data:image/jpeg;base64,/9j/${'B'.repeat(40)}`);
    assert.equal(seen!.url, 'https://api.cloudflare.com/client/v4/accounts/acct123/ai/run/@cf/black-forest-labs/flux-1-schnell');
    assert.equal(seen!.auth, 'Bearer tok456');
    assert.match(seen!.body.prompt, /a nebula oracle/);
    assert.ok(seen!.body.steps <= 8, 'FLUX schnell allows at most 8 steps');

    const busy = (async () => new Response(JSON.stringify({ success: false, errors: [{ message: 'rate' }] }), { status: 429 })) as unknown as typeof fetch;
    await assert.rejects(A.drawAvatar('x', undefined, busy), /busy/);
    const notJpeg = (async () => new Response(JSON.stringify({ success: true, result: { image: 'iVBORw0KGgo=' } }), { status: 200 })) as unknown as typeof fetch;
    await assert.rejects(A.drawAvatar('x', undefined, notJpeg), /Could not draw/);

    const list = await (await call(A_COOKIE, 'GET', '/api/avatars')).json() as { generate: { available: boolean } };
    assert.equal(list.generate.available, true);
  } finally {
    delete process.env.CLOUDFLARE_AI_ACCOUNT_ID; delete process.env.CLOUDFLARE_AI_TOKEN;
  }
});

test('deleting a workspace removes its avatars and personas', () => {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_gone', 'gone@example.com', 'gone', now());
  db.prepare('INSERT INTO avatars(id,user_id,name,image,created_at) VALUES (?,?,?,?,?)').run('avt_g', 'usr_gone', 'g', JPEG, now());
  db.prepare('INSERT INTO personas(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('prs_g', 'usr_gone', 'g', now(), now());
  db.prepare('DELETE FROM users WHERE id=?').run('usr_gone');
  assert.equal((db.prepare("SELECT COUNT(*) n FROM avatars WHERE user_id='usr_gone'").get() as { n: number }).n, 0);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM personas WHERE user_id='usr_gone'").get() as { n: number }).n, 0);
});
