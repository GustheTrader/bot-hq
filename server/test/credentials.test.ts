import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Settings → Secrets and Access tokens: .env reading, who may read which secret, and what a token may and may not do.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credentials-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.PROVIDER_KEYS_FILE = path.join(dir, 'provider-keys.json');
process.env.SESSION_SECRET = 'test-secret';
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.DEMO_EMAIL = 'demo@example.com';

const { parseDotenv, isEnvFile } = await import('../src/lib/dotenv.js');
const { db, now } = await import('../src/db.js');
const { newId, sha256 } = await import('../src/lib/ids.js');
const { createSession, requireUser } = await import('../src/lib/auth.js');
const SS = await import('../src/space-secrets.js');
const T = await import('../src/access-tokens.js');
const A = await import('../src/access.js');
const S = await import('../src/spaces.js');
const { credentialsApi } = await import('../src/routes-credentials.js');
const { Hono } = await import('hono');
after(() => { try { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch { /* still open on Windows */ } });

const mkUser = (email?: string) => {
  const id = newId('usr');
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, email ?? `${id}@example.com`, id, now());
  return id;
};
const mkBot = (userId: string, spaceId: string | null = null) => {
  const id = newId('bot');
  db.prepare('INSERT INTO bots(id,user_id,name,space_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, userId, id, spaceId, now(), now());
  return id;
};
const owner = mkUser(), editor = mkUser(), viewer = mkUser(), stranger = mkUser(), demo = mkUser('demo@example.com');
for (const id of [editor, viewer]) db.prepare('INSERT INTO workspace_members(user_id,workspace_id,added_at) VALUES (?,?,?)').run(id, owner, now());
A.setRole(owner, viewer, 'viewer');

const app = new Hono();
app.get('/in/:id', (c) => { createSession(c, c.req.param('id')); return c.text('ok'); });
app.route('/api/credentials', credentialsApi);
app.use('/api/*', requireUser);
app.all('/api/*', (c) => c.json({ user: (c as any).get('user') }));
const cookies = new Map<string, string>();
const cookieFor = async (id: string) => {
  if (!cookies.has(id)) cookies.set(id, (await app.request(`/in/${id}`)).headers.get('set-cookie')!.split(';')[0]);
  return cookies.get(id)!;
};
const as = async (id: string, method: string, url: string, body?: unknown) => {
  const res = await app.request(url, { method, headers: { cookie: await cookieFor(id), 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
};
const withToken = async (secret: string, method: string, url: string, headers: Record<string, string> = {}) => {
  const res = await app.request(url, { method, headers: { authorization: `Bearer ${secret}`, ...headers } });
  return { status: res.status, body: (await res.json()) as any };
};

test('.env text: comments, export, quotes, several lines, CRLF and a BOM', () => {
  const { entries, skipped } = parseDotenv('\uFEFF# a comment\r\nexport A_KEY=one # why\r\nB_KEY="two # not a comment\\nnext"\r\nC_KEY=\'raw \\n $A_KEY\'\r\nURL=https://x.test/#part?a=b\r\nPEM="-----BEGIN\r\nabc\r\n-----END"\r\nA_KEY=last\r\n');
  assert.deepEqual(skipped, []);
  assert.deepEqual(Object.fromEntries(entries.map((e) => [e.name, e.value])), {
    A_KEY: 'last', B_KEY: 'two # not a comment\nnext', C_KEY: 'raw \\n $A_KEY', URL: 'https://x.test/#part?a=b', PEM: '-----BEGIN\nabc\n-----END',
  });
});

test('.env text: what is left out names the line and never repeats its text', () => {
  const r = parseDotenv('EMPTY=\nsk_live_pasted_alone\n1BAD=secretvalue\nOPEN="never closed\nNEXT="fine"\nBLANK=""');
  assert.deepEqual(r.entries, [{ name: 'NEXT', value: 'fine' }], 'a stray quote does not swallow the next line');
  assert.deepEqual(r.skipped.map((s) => [s.line, s.name]), [[1, 'EMPTY'], [2, null], [3, null], [4, 'OPEN'], [6, 'BLANK']]);
  assert.ok(!/sk_live|secretvalue|never closed\n/.test(JSON.stringify(r.skipped)));
  const swallowed = parseDotenv('OPEN="never closed\nAPI_KEY=secret"\nexport OTHER=x');
  assert.deepEqual(swallowed.entries, [{ name: 'API_KEY', value: 'secret"' }, { name: 'OTHER', value: 'x' }], 'a later line that closes the quote is still its own key');
  assert.deepEqual(swallowed.skipped.map((s) => s.name), ['OPEN']);
  const pem = '-----BEGIN KEY-----\nMIIab\nQk3z0==\n-----END KEY-----';
  assert.equal(parseDotenv(`PEM="${pem}"\nRAW="abc\nQk3z0="`).entries[0].value, pem, 'base64 padding is not taken for a key');
  assert.equal(parseDotenv('RAW="abc\nQk3z0="').entries[0].value, 'abc\nQk3z0=');
  assert.deepEqual(['.env', '.env.local', 'cloudflare-setup.env', '.env.example', 'environment.txt', 'a.envx'].map(isEnvFile), [true, true, true, false, false, false]);
});

test('general secrets reach only bots with no workspace, and workspace secrets only that workspace', () => {
  const sp = S.createSpace(owner, { name: 'Client A' });
  const general = mkBot(owner), inA = mkBot(owner, sp.id), other = mkBot(stranger);
  SS.setSpaceSecret(owner, null, { name: 'SHARED', value: 'general-value', note: 'keep me' });
  SS.setSpaceSecret(owner, sp.id, { name: 'SHARED', value: 'client-value' });
  assert.deepEqual(SS.readSecretForBot(general, 'SHARED'), { value: 'general-value', space: 'General' });
  assert.deepEqual(SS.readSecretForBot(inA, 'SHARED'), { value: 'client-value', space: 'Client A' });
  SS.setSpaceSecret(owner, null, { name: 'ONLY_GENERAL', value: 'v' });
  assert.throws(() => SS.readSecretForBot(inA, 'ONLY_GENERAL'), /No secret named/);
  assert.throws(() => SS.readSecretForBot(other, 'SHARED'), /No secret named/);
  assert.deepEqual(SS.secretNamesForBot(other), []);
  assert.equal(SS.setSpaceSecret(owner, null, { name: 'SHARED', value: 'new' }).note, 'keep me', 'a new value keeps the note');
  const id = SS.listSpaceSecrets(owner, null).find((s) => s.name === 'SHARED')!.id;
  assert.equal(SS.deleteSpaceSecret(stranger, null, id), false);
  assert.equal(SS.readSecretForBot(general, 'SHARED').value, 'new', 'still there after a stranger tried to delete it');
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM account_secrets').all()).includes('general-value'));
  assert.equal(SS.setSpaceSecret(owner, null, { name: 'SHARED', value: 'new', note: '' }).note, '', 'an empty note clears it');
});

test('import over HTTP: values never come back, all or none is saved, roles and the demo account are respected', async () => {
  const u = '/api/credentials/secrets';
  const ok = await as(owner, 'POST', `${u}/import`, { text: 'ONE=value-1\nTWO=value-2\nEMPTY=' });
  assert.equal(ok.status, 201);
  assert.deepEqual(ok.body.saved.map((s: any) => s.name), ['ONE', 'TWO']);
  assert.equal(ok.body.skipped.length, 1);
  assert.ok(!JSON.stringify([ok.body, (await as(owner, 'GET', u)).body]).includes('value-'));
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM audit_log').all()).includes('value-1'), 'nor into the activity log');
  const bad = await as(owner, 'POST', `${u}/import`, { text: `GOOD=1\nLONG=${'x'.repeat(8001)}` });
  assert.equal(bad.status, 400);
  assert.ok(!(await as(owner, 'GET', u)).body.secrets.some((s: any) => s.name === 'GOOD'), 'nothing saved');
  assert.equal((await as(editor, 'POST', u, { name: 'FROM_EDITOR', value: 'v' })).status, 201);
  assert.equal((await as(viewer, 'POST', u, { name: 'NOPE', value: 'v' })).status, 403);
  assert.equal((await as(viewer, 'POST', `${u}/import`, { text: 'NOPE=1' })).status, 403);
  assert.equal((await as(viewer, 'DELETE', `${u}/${ok.body.saved[0].id}`)).status, 403);
  assert.equal((await as(stranger, 'DELETE', `${u}/${ok.body.saved[0].id}`)).status, 404);
  assert.equal((await as(stranger, 'GET', `${u}?space=${S.createSpace(owner, { name: 'Private' }).id}`)).status, 404);
  assert.equal((await as(demo, 'GET', u)).status, 403);
  assert.equal((await as(demo, 'POST', '/api/credentials/tokens', { name: 'x', scope: 'read', expiresInDays: 30 })).status, 403);
  assert.equal((await as(owner, 'DELETE', `${u}/${ok.body.saved[0].id}`)).status, 200);
});

test('tokens: shown once, stored as a hash, listed only to their maker', async () => {
  const u = '/api/credentials/tokens';
  const made = await as(owner, 'POST', u, { name: 'Laptop', scope: 'read', expiresInDays: 30 });
  assert.equal(made.status, 201);
  assert.match(made.body.secret, /^bothq_sk_.{43}$/);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM access_tokens').all()).includes(made.body.secret));
  assert.equal((db.prepare('SELECT hash FROM access_tokens WHERE id=?').get(made.body.token.id) as any).hash, sha256(made.body.secret));
  assert.ok(!JSON.stringify((await as(owner, 'GET', u)).body).includes(made.body.secret));
  assert.deepEqual((await as(editor, 'GET', u)).body.tokens, []);
  assert.equal((await as(editor, 'DELETE', `${u}/${made.body.token.id}`)).status, 404);
  for (const bad of [{ scope: 'read', expiresInDays: 30 }, { name: 'x', scope: 'admin', expiresInDays: 30 }, { name: 'x', scope: 'read' }, { name: 'x', scope: 'read', expiresInDays: 0 }]) {
    assert.equal((await as(owner, 'POST', u, bad)).status, 400);
  }
  assert.equal((await as(viewer, 'POST', u, { name: 'x', scope: 'message', expiresInDays: 30 })).status, 403);
  assert.equal((await as(owner, 'DELETE', `${u}/${made.body.token.id}`)).status, 200);
  assert.equal((await withToken(made.body.secret, 'GET', '/api/bots')).status, 401, 'a deleted token stops at once');
});

test('tokens reach only the listed routes, and never fall back to a cookie', async () => {
  const read = T.createAccessToken(owner, { name: 'r', scope: 'read', expiresInDays: null }).secret;
  const send = T.createAccessToken(owner, { name: 'm', scope: 'message', expiresInDays: 1 }).secret;
  for (const p of ['/api/bots', '/api/bots/bot_1/rows', '/api/bots/bot_1/tasks', '/api/tasks', '/api/routines', '/api/board', '/api/rooms']) assert.equal((await withToken(read, 'GET', p)).status, 200, p);
  assert.equal((await withToken(read, 'POST', '/api/bots/bot_1/messages')).status, 403);
  assert.equal((await withToken(send, 'POST', '/api/bots/bot_1/messages')).status, 200);
  const closed: [string, string][] = [
    ['POST', '/api/approvals/apr_1'], ['POST', '/api/bots/bot_1/cards/3/answer'], ['GET', '/api/credentials/secrets'], ['POST', '/api/credentials/tokens'],
    ['PUT', '/api/policies/space_secret'], ['PATCH', '/api/board/card_1'], ['GET', '/api/bots/bot_1/files/raw'], ['GET', '/api/bots/bot_1/settings'], ['PATCH', '/api/bots/bot_1/harness'],
    ['DELETE', '/api/bots/bot_1'], ['POST', '/api/bots'], ['GET', '/api/me/keys'], ['GET', '/api/computer/provider-keys'], ['GET', '/api/something-new'], ['GET', '/api/bots/bot_1/rows/../../../approvals'],
  ];
  const cookie = await cookieFor(owner);
  for (const [m, p] of closed) assert.equal((await withToken(send, m, p, { cookie })).status, 403, `${m} ${p}`);
  assert.equal((await withToken('bothq_sk_wrong', 'GET', '/api/bots', { cookie })).status, 401);
});

test('a token follows its maker: workspace, role, removal and expiry', async () => {
  const { secret, token } = T.createAccessToken(editor, { name: 'e', scope: 'message', expiresInDays: 1 });
  const me = (await withToken(secret, 'GET', '/api/bots')).body.user;
  assert.deepEqual([me.id, me.actorId], [owner, editor]);
  assert.ok(T.listAccessTokens(editor)[0].lastUsedAt);
  A.setRole(owner, editor, 'viewer');
  assert.equal((await withToken(secret, 'POST', '/api/bots/bot_1/messages')).status, 403);
  db.prepare('DELETE FROM workspace_members WHERE user_id=?').run(editor);
  assert.equal((await withToken(secret, 'GET', '/api/bots')).body.user.id, editor, 'no longer the owner’s workspace');
  db.prepare('UPDATE access_tokens SET expires_at=? WHERE id=?').run(now() - 1, token.id);
  assert.equal((await withToken(secret, 'GET', '/api/bots')).status, 401);
});
