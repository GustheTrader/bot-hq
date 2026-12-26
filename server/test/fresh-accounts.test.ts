import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.DB_PATH = (await import('node:path')).join((await import('node:os')).tmpdir(), `fresh-accounts-test-${process.pid}.db`);
// Room for exactly one bot: the owner's main bot fills the computer.
process.env.MAX_BOTS = '1';
process.env.ALLOWED_EMAILS = '';

const { db, now } = await import('../src/db.js');
// The server adds this column at start-up (index.ts); bot counts read it.
(await import('../src/agent/subagents.js')).initSubagents();
const { findOrCreateUser } = await import('../src/routes.js');
const { freeModelConfig, ownsComputer } = await import('../src/computer-owner.js');
const { workspaceApi } = await import('../src/routes-workspace.js');
const { createSession } = await import('../src/lib/auth.js');
const { Hono } = await import('hono');

const bots = (userId: string) => db.prepare('SELECT engine, is_primary, provider, model, code_mode FROM bots WHERE user_id=?').all(userId) as any[];

test('the first account owns the computer: its main bot is the primary agent, on the owner’s own settings', () => {
  const { id } = findOrCreateUser('owner@example.com', 'Owner');
  assert.equal(ownsComputer(id), true);
  assert.deepEqual(bots(id).map((b) => [b.engine, b.is_primary, b.code_mode]), [['primary', 1, 0]]);
  const started = db.prepare('SELECT provider, model FROM bots WHERE user_id=?').get(id) as { provider: string; model: string };
  assert.equal(started.provider, 'ollama-cloud');
  assert.equal(started.model, 'deepseek-v4.1-flash:1214');
});

test('a new account that cannot get its main bot is not left half-made', () => {
  assert.throws(() => findOrCreateUser('new@example.com', 'New'), /team is full/);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM users WHERE email='new@example.com'").get() as any).n, 0, 'no account without its bot');
});

test('an account left without a bot by an older sign-in still signs in, and gets its bot once there is room', () => {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_lone', 'lone@example.com', 'Lone', now());
  const r = findOrCreateUser('lone@example.com');
  assert.deepEqual(r, { id: 'usr_lone', isNew: false }, 'the full computer does not block the sign-in');
  assert.equal(bots('usr_lone').length, 0);
  assert.equal(ownsComputer('usr_lone'), false);
});

test('another account starts on the free open-weight model and nothing else of the owner’s', () => {
  const primary = {
    model: { default: 'gpt-6.1-terra', provider: 'openai-codex' },
    providers: { 'modal-deepseek': { api: 'https://x', key_cmd: 'cat /k' }, 'modal-shared': { api: 'https://y' } },
    custom_providers: [{ name: 'cheaper-inference' }], fallback_model: 'z', auxiliary: { a: 1 },
  };
  assert.deepEqual(freeModelConfig(primary, 'modal-deepseek', 'deepseek-v4.1-flash'), {
    providers: { 'modal-deepseek': { api: 'https://x', key_cmd: 'cat /k' } },
    model: { default: 'deepseek-v4.1-flash', provider: 'modal-deepseek' },
  });
  assert.deepEqual(freeModelConfig({ providers: {} }, 'modal-deepseek', 'x'), {}, 'no free provider on this computer: nothing copied');
});

test('the GitHub panel answers only in the owner’s workspace', async () => {
  const owner = (db.prepare("SELECT id FROM users WHERE email='owner@example.com'").get() as any).id;
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_member', 'member@example.com', 'Member', now());
  db.prepare('INSERT INTO workspace_members(user_id, workspace_id, added_at) VALUES (?,?,?)').run('usr_member', owner, now());
  const signIn = new Hono();
  signIn.get('/:id', (c) => { createSession(c, c.req.param('id')); return c.text('ok'); });
  const cookie = async (id: string) => (await signIn.request(`/${id}`)).headers.get('set-cookie')!.split(';')[0];
  const as = async (id: string, path: string, method = 'GET') => workspaceApi.request(path, { method, headers: { cookie: await cookie(id), 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });

  for (const [path, method] of [['/github', 'GET'], ['/github/repos', 'GET'], ['/github/device', 'GET'], ['/github/open', 'POST'], ['/clone', 'POST']]) {
    const r = await as('usr_lone', path, method);
    assert.equal(r.status, 403, `${method} ${path}`);
    assert.match(((await r.json()) as any).error, /linked to its owner/);
  }
  assert.equal((await as(owner, '/github/device')).status, 200, 'the owner keeps GitHub');
  assert.equal((await as('usr_member', '/github/device')).status, 200, 'a team member works in the owner’s workspace');
});
