/**
 * Pull request cards: GET /api/github-pr. GitHub is mocked throughout, both fetch and gh.
 *
 * Run: npm test -w server   (tsx --test test/*.test.ts)
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'github-pr-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
for (const k of ['XAI_API_KEY', 'COMPOSIO_API_KEY', 'SESSION_SECRET']) process.env[k] = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.BH_HOME_ROOT = path.join(tmp, 'homes');
process.env.GITHUB_BACKUP_DIR = path.join(tmp, 'accounts');
process.env.GH_TOKEN = 'owner-token';
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

const { db, now } = await import('../src/db.js');
const { githubPrApi, setGhForTests } = await import('../src/routes-github-pr.js');
const { accountGhDir } = await import('../src/account-github.js');
const { createSession } = await import('../src/lib/auth.js');
await import('../src/team-members.js'); // the workspace_members table
const { Hono } = await import('hono');

const app = new Hono();
app.get('/in/:id', (c) => { createSession(c, c.req.param('id')); return c.text('ok'); });
app.route('/api/github-pr', githubPrApi);

const person = async (id: string) => {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@e.test`, id, now());
  return ((await app.request(`/in/${id}`)).headers.get('set-cookie') ?? '').split(';')[0];
};
const connect = (id: string, hosts: string) => {
  fs.mkdirSync(accountGhDir(id), { recursive: true });
  fs.writeFileSync(path.join(accountGhDir(id), 'hosts.yml'), hosts);
};
const owner = await person('usr_owner');
db.prepare('INSERT INTO bots(id,user_id,name,engine,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('bot_o', 'usr_owner', 'O', 'primary', now(), now());
const ann = await person('usr_ann');
connect('usr_ann', 'github.com:\n    user: ann\n    oauth_token: ann-token\n');
const bob = await person('usr_bob');
const keyring = await person('usr_keyring');
connect('usr_keyring', 'github.com:\n    user: kay\n');

const PULL = {
  title: '<b>Fix</b> login', state: 'open', draft: false, merged: false, user: { login: 'ann', email: 'x@e.test' }, head: { ref: 'fix/login' }, base: { ref: 'main' },
  additions: 12, deletions: 3, body: 'private notes',
};
const CARD = { title: '<b>Fix</b> login', status: 'open', author: 'ann', head: 'fix/login', base: 'main', additions: 12, deletions: 3 };

let fetched: { url: string; init: RequestInit }[] = [];
let ghCalls: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
let github: () => Promise<Response> = async () => Response.json(PULL);
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: any, init: any) => { fetched.push({ url: String(url), init }); return github(); }) as typeof fetch;
after(() => { globalThis.fetch = realFetch; });
const ghSays = (r: { ok: boolean; stdout?: string; stderr?: string }) => setGhForTests(async (args, env) => { ghCalls.push({ args, env }); return { stdout: '', stderr: '', ...r }; });
beforeEach(() => { fetched = []; ghCalls = []; github = async () => Response.json(PULL); ghSays({ ok: true, stdout: JSON.stringify(PULL) }); });

const ask = (cookie: string | null, q: Record<string, string>) => app.request(`/api/github-pr?${new URLSearchParams(q)}`, { headers: cookie ? { cookie } : {} });
const pr = async (cookie: string, repo: string) => ((await (await ask(cookie, { owner: 'acme', repo, number: '7' })).json()) as any).pr;

test('signed out is refused before GitHub is asked', async () => {
  assert.equal((await ask(null, { owner: 'acme', repo: 'site', number: '7' })).status, 401);
  assert.equal(fetched.length + ghCalls.length, 0);
});

test('anything but an owner, a repo and a number is a 400', async () => {
  const good = { owner: 'acme', repo: 'site', number: '7' };
  const bad = [
    {}, { owner: 'acme', repo: 'site' },
    ...['', '..', '-a', 'a-', 'a--b', 'a/b', 'a_b', 'a.b', 'a@evil.test', 'a\n', 'a'.repeat(40)].map((o) => ({ ...good, owner: o })),
    ...['', '.', '..', 'a/b', '../x', 'a?b', 'a#b', 'a%2f', 'a b', 'a\n', 'a'.repeat(101)].map((r) => ({ ...good, repo: r })),
    ...['', '0', '-1', '1.5', '1e3', '07', '7/files', '7\n', '1'.repeat(10)].map((n) => ({ ...good, number: n })),
  ];
  for (const q of bad) assert.equal((await ask(bob, q as Record<string, string>)).status, 400, JSON.stringify(q));
  assert.equal(fetched.length + ghCalls.length, 0);
});

test('an account without GitHub reads as the public, gets only the card’s fields, and is cached', async () => {
  assert.deepEqual(await pr(bob, 'plain'), CARD);
  assert.deepEqual(await pr(bob, 'plain'), CARD);
  assert.deepEqual(fetched.map((f) => f.url), ['https://api.github.com/repos/acme/plain/pulls/7']);
  assert.equal(new Headers(fetched[0].init.headers).has('authorization'), false);
  assert.equal(fetched[0].init.redirect, 'error');
  assert.ok(fetched[0].init.signal);
  assert.equal(ghCalls.length, 0);
});

test('a private pull request cached for one account is never served to another', async () => {
  github = async () => Response.json({ message: 'Not Found' }, { status: 404 });
  assert.deepEqual(await pr(ann, 'secret'), CARD);
  assert.equal(await pr(bob, 'secret'), null);
  assert.deepEqual(await pr(ann, 'secret'), CARD);
  assert.equal(ghCalls.length, 1);
});

test('an account reads with its own sign-in, never the computer’s', async () => {
  await pr(ann, 'own');
  assert.deepEqual(ghCalls[0].args, ['api', '--hostname', 'github.com', '--method', 'GET', 'repos/acme/own/pulls/7']);
  assert.equal(ghCalls[0].env.GH_CONFIG_DIR, accountGhDir('usr_ann'));
  assert.equal(ghCalls[0].env.GH_TOKEN, undefined);
  // A sign-in whose token is in the computer's shared keyring could resolve to the owner's: not used.
  await pr(keyring, 'own');
  assert.equal(ghCalls.length, 1);
});

test('the computer’s owner reads with the computer’s sign-in; a member of the workspace does not', async () => {
  await pr(owner, 'mine');
  assert.equal(ghCalls.length, 1);
  assert.equal(ghCalls[0].env.GH_CONFIG_DIR, process.env.GH_CONFIG_DIR);

  const mem = await person('usr_mem');
  const cols = (db.prepare('PRAGMA table_info(workspace_members)').all() as any[]).filter((c) => c.notnull && c.dflt_value === null).map((c) => c.name);
  const value = (c: string) => (c === 'user_id' ? 'usr_mem' : c === 'workspace_id' ? 'usr_owner' : /_at$/.test(c) ? now() : 'x');
  const all = [...new Set(['user_id', 'workspace_id', ...cols])];
  db.prepare(`INSERT INTO workspace_members(${all.join(',')}) VALUES (${all.map(() => '?').join(',')})`).run(...all.map(value));
  github = async () => new Response('', { status: 404 });
  assert.equal(await pr(mem, 'mine'), null);
  assert.equal(ghCalls.length, 1);
});

test('when GitHub fails the answer is only "no card"', async () => {
  const failures: [string, () => Promise<Response>][] = [
    ['limited', async () => Response.json({ message: 'API rate limit exceeded for 1.2.3.4' }, { status: 403 })],
    ['offline', async () => { throw new TypeError('fetch failed'); }],
    ['garbage', async () => new Response('<html>')],
    ['shape', async () => Response.json({ title: 'x' })],
  ];
  for (const [repo, answer] of failures) {
    github = answer;
    const r = await ask(bob, { owner: 'acme', repo, number: '7' });
    assert.equal(r.status, 200, repo);
    assert.equal(await r.text(), '{"pr":null}', repo);
  }
});

test('when gh fails a public pull request is still read, but a 404 is final', async () => {
  ghSays({ ok: false, stderr: 'gh: Bad credentials (HTTP 401)' });
  assert.deepEqual(await pr(ann, 'expired'), CARD);
  assert.equal(fetched.length, 1);
  ghSays({ ok: false, stderr: 'gh: Not Found (HTTP 404)' });
  assert.equal(await pr(ann, 'missing'), null);
  assert.equal(fetched.length, 1);
});

test('draft, merged and closed', async () => {
  for (const [status, extra] of [['draft', { draft: true }], ['merged', { state: 'closed', merged: true }], ['closed', { state: 'closed', draft: true }]] as const) {
    github = async () => Response.json({ ...PULL, ...extra });
    assert.equal((await pr(bob, `is-${status}`)).status, status);
  }
});
