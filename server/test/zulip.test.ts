import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The store reads DB_PATH at import time, so point it at a scratch file before importing.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zulip-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.SESSION_SECRET = 'test-secret';
process.env.ORGO_API_KEY = 'test';

const { db, now } = await import('../src/db.js');
const { newId } = await import('../src/lib/ids.js');
const { initRooms, createTeam, addHuman, setTeamRoster, postToRoom } = await import('../src/agent/rooms.js');
const Z = await import('../src/zulip.js');

initRooms();
Z.initZulip();

const cfg = { url: 'https://chat.example', email: 'bothq@chat.example', apiKey: 'svc-key', jwtKey: 'k'.repeat(64) };

/** A fake Zulip: users, bots, channels and subscriptions in memory, answering like the real API. */
function fakeZulip() {
  let nextId = 100;
  const users = new Map<number, { email: string; name: string; bot: boolean; key: string }>([[1, { email: cfg.email, name: 'Bot HQ', bot: false, key: 'svc-key' }]]);
  const channels = new Map<string, { id: number; subs: Set<number>; archived?: boolean }>();
  const posts: { as: string; to: number; topic: string; content: string }[] = [];
  const calls: string[] = [];
  const byEmail = (e: string) => [...users.entries()].find(([, u]) => u.email === e)?.[0];
  const f: Z.Fetch = async (url, init) => {
    const u = new URL(url);
    const p = u.pathname.replace('/api/v1', '');
    const form = new URLSearchParams(init.method === 'GET' ? u.search : init.body ?? '');
    const asEmail = Buffer.from(init.headers.Authorization.slice(6), 'base64').toString().split(':')[0];
    calls.push(`${init.method} ${p}`);
    const ok = (body: any) => ({ ok: true, status: 200, json: async () => ({ result: 'success', ...body }) });
    const err = (msg: string, status = 400) => ({ ok: false, status, json: async () => ({ result: 'error', msg }) });
    const json = (k: string) => JSON.parse(form.get(k) ?? 'null');
    if (init.method === 'GET' && p === '/users/me') return ok({ user_id: byEmail(asEmail) });
    if (init.method === 'GET' && p === '/users/me/subscriptions') {
      const me = byEmail(asEmail)!;
      return ok({ subscriptions: [...channels.entries()].filter(([, c]) => c.subs.has(me)).map(([name, c]) => ({ name, stream_id: c.id, is_archived: !!c.archived })) });
    }
    if (init.method === 'GET' && p === '/get_stream_id') {
      const c = channels.get(form.get('stream')!);
      return c && !c.archived ? ok({ stream_id: c.id }) : err('Invalid channel name');
    }
    if (init.method === 'POST' && p === '/bots') {
      const id = nextId++;
      users.set(id, { email: `${form.get('short_name')}-bot@chat.example`, name: form.get('full_name')!, bot: true, key: `key-${id}` });
      return ok({ user_id: id, api_key: `key-${id}` });
    }
    if (init.method === 'PATCH' && p.startsWith('/bots/')) { users.get(Number(p.split('/')[2]))!.name = form.get('full_name')!; return ok({}); }
    if (init.method === 'GET' && p.startsWith('/users/')) {
      const key = decodeURIComponent(p.slice(7));
      const id = /^\d+$/.test(key) ? Number(key) : byEmail(key);
      const user = id != null ? users.get(id) : undefined;
      return user ? ok({ user: { user_id: id, email: user.email, full_name: user.name } }) : err('No such user');
    }
    if (init.method === 'POST' && p === '/users') {
      const id = nextId++;
      users.set(id, { email: form.get('email')!, name: form.get('full_name')!, bot: false, key: '' });
      return ok({ user_id: id });
    }
    if (p === '/users/me/subscriptions') {
      const subs = json('subscriptions') as any[];
      const principals = json('principals') as number[];
      for (const s of subs) {
        const name = typeof s === 'string' ? s : s.name;
        if (init.method === 'POST') {
          if (!channels.has(name)) channels.set(name, { id: nextId++, subs: new Set() });
          for (const id of principals) channels.get(name)!.subs.add(id);
        } else for (const id of principals) channels.get(name)?.subs.delete(id);
      }
      return ok({});
    }
    if (p.match(/^\/streams\/\d+\/members$/)) {
      const ch = [...channels.values()].find((c) => c.id === Number(p.split('/')[2]))!;
      return ok({ subscribers: [...ch.subs] });
    }
    if (init.method === 'POST' && p === '/messages') {
      posts.push({ as: asEmail, to: Number(form.get('to')), topic: form.get('topic')!, content: form.get('content')! });
      return ok({ id: posts.length });
    }
    return err(`unexpected ${init.method} ${p}`, 404);
  };
  return { f, users, channels, posts, calls, byEmail };
}

function mkUser(): string {
  const id = newId('usr');
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.com`, id, now());
  return id;
}
function mkBot(userId: string, name: string): string {
  const id = newId('bot');
  db.prepare('INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, userId, name, '', '', '', 'blob', 'blue', 'personal', now(), now());
  return id;
}

test('zulipConfig needs an https URL, the service account and the JWT key (keys from files too)', () => {
  assert.equal(Z.zulipConfig({}), null);
  assert.equal(Z.zulipConfig({ ZULIP_URL: 'chat.example', ZULIP_EMAIL: 'a@b', ZULIP_API_KEY: 'x', ZULIP_JWT_KEY: 'y' }), null);
  assert.equal(Z.zulipConfig({ ZULIP_URL: 'http://chat.example', ZULIP_EMAIL: 'a@b', ZULIP_API_KEY: 'x', ZULIP_JWT_KEY: 'y' }), null);
  assert.equal(Z.zulipConfig({ ZULIP_URL: 'http://localhost:9991', ZULIP_EMAIL: 'a@b', ZULIP_API_KEY: 'x', ZULIP_JWT_KEY: 'y' })?.url, 'http://localhost:9991');
  const kf = path.join(dir, 'api.key');
  fs.writeFileSync(kf, 'from-file\n');
  const c = Z.zulipConfig({ ZULIP_URL: 'https://chat.example/', ZULIP_EMAIL: 'a@b', ZULIP_API_KEY_FILE: kf, ZULIP_JWT_KEY: 'y' });
  assert.deepEqual(c, { url: 'https://chat.example', email: 'a@b', apiKey: 'from-file', jwtKey: 'y' });
});

test('signJwt makes an HS256 token Zulip can verify', () => {
  const t = Z.signJwt({ email: 'dana@example.com', exp: 9 }, 'secret');
  const [h, b, s] = t.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url').toString()), { alg: 'HS256', typ: 'JWT' });
  assert.equal(JSON.parse(Buffer.from(b, 'base64url').toString()).email, 'dana@example.com');
  assert.equal(s, crypto.createHmac('sha256', 'secret').update(`${h}.${b}`).digest('base64url'));
});

test('Zulip mentions become the @Name that team dispatch looks for', () => {
  assert.equal(Z.fromZulipText('hey @**Scout** and @**Dana Lee|12**, also @_**Analyst**'), 'hey @Scout and @Dana Lee, also @Analyst');
  assert.equal(Z.botShortName('Revenue Scout!', 'bot_AbC12xyz'), 'revenue-scout-12xyz');
  assert.match(Z.channelHash(42, 'Growth Team'), /^#narrow\/channel\/42-Growth-Team$/);
});

test('syncTeam makes the channel, a Zulip bot per Bot and a user per person, and drops only what it made', async () => {
  const z = fakeZulip();
  Z.setZulipFetch(z.f);
  const owner = mkUser();
  const scout = mkBot(owner, 'Scout');
  const analyst = mkBot(owner, 'Analyst');
  const dana = addHuman(owner, 'Dana', 'Dana@Example.com');
  const noEmail = addHuman(owner, 'Pat');
  const team = createTeam(owner, 'Growth', { botIds: [scout, analyst], humanIds: [dana, noEmail] });

  const ch = await Z.syncTeam(cfg, team);
  assert.equal(ch.channelName, 'Growth');
  const subs = z.channels.get('Growth')!.subs;
  const scoutId = z.byEmail(`${Z.botShortName('Scout', scout)}-bot@chat.example`)!;
  const danaId = z.byEmail('dana@example.com')!;
  assert.ok(subs.has(1) && subs.has(scoutId) && subs.has(danaId));
  assert.equal(subs.size, 4, 'service account, two Bots, Dana (Pat has no email)');

  // Someone added in Zulip itself stays; Analyst leaves the roster and is taken off the channel.
  subs.add(1234);
  setTeamRoster(team, [scout], [dana, noEmail]);
  const before = z.calls.filter((c) => c === 'POST /bots').length;
  await Z.syncTeam(cfg, team);
  assert.equal(z.calls.filter((c) => c === 'POST /bots').length, before, 'no Bot is made twice');
  assert.ok(subs.has(1234) && subs.has(scoutId) && !subs.has(z.byEmail(`${Z.botShortName('Analyst', analyst)}-bot@chat.example`)!));
});

test('a message from a person in Zulip lands in the team chat and is dispatched; our own posts are ignored', async () => {
  const z = fakeZulip();
  Z.setZulipFetch(z.f);
  const owner = mkUser();
  const lead = mkBot(owner, 'Lead');
  const team = createTeam(owner, 'Ops', { botIds: [lead] });
  const { channelId } = await Z.syncTeam(cfg, team);

  const sent: [string, string][] = [];
  const dispatch = (t: string, text: string) => sent.push([t, text]);
  const msg = { id: 1, type: 'stream', stream_id: channelId, subject: 'launch', content: 'can @**Lead** check this?', sender_id: 500, sender_email: 'dana@example.com', sender_full_name: 'Dana' };
  assert.equal(Z.handleZulipMessage(cfg, msg, dispatch), team);
  assert.equal(sent.length, 1);
  assert.match(sent[0][1], /From Dana <dana@example.com>[\s\S]*can @Lead check this\?/);
  const row = db.prepare("SELECT body FROM rows WHERE bot_id=? AND kind='message' ORDER BY seq DESC LIMIT 1").get(team) as any;
  assert.equal(JSON.parse(row.body).author, 'Dana');

  assert.equal(Z.handleZulipMessage(cfg, { ...msg, sender_email: cfg.email }, dispatch), null);
  // Zulip hides real addresses by default: the service account is recognised by its id (1 in the fake).
  assert.equal(Z.handleZulipMessage(cfg, { ...msg, sender_id: 1, sender_email: 'user1@chat.example' }, dispatch), null);
  assert.equal(Z.handleZulipMessage(cfg, { ...msg, sender_email: 'lead-abcde-bot@chat.example' }, dispatch), null);
  assert.equal(Z.handleZulipMessage(cfg, { ...msg, stream_id: 99999 }, dispatch), null);
  assert.equal(Z.handleZulipMessage(cfg, { ...msg, type: 'private' }, dispatch), null);
  assert.equal(sent.length, 1);

  // A Bot's reply goes to Zulip as that Bot, in the topic the person used.
  Z.startZulipBridge(cfg, { listen: false });
  assert.equal(postToRoom(lead, 'Ops', 'On it.'), 'Posted to the team.');
  await new Promise((r) => setTimeout(r, 50));
  const post = z.posts.at(-1)!;
  assert.equal(post.as, `${Z.botShortName('Lead', lead)}-bot@chat.example`);
  assert.deepEqual([post.to, post.topic, post.content], [channelId, 'launch', 'On it.']);
});

test('openTeamChat joins the person to the channel and returns a JWT sign-in form for it', async () => {
  const z = fakeZulip();
  Z.setZulipFetch(z.f);
  const owner = mkUser();
  const team = createTeam(owner, 'Design', { botIds: [mkBot(owner, 'Pixel')] });
  const html = await Z.openTeamChat(cfg, team, { email: 'Jo@Example.com', name: 'Jo' });
  const ch = z.channels.get('Design')!;
  assert.ok(ch.subs.has(z.byEmail('jo@example.com')!));
  assert.ok(html.includes(`action="https://chat.example/accounts/login/jwt/#narrow/channel/${ch.id}-Design"`));
  const token = /name="token" value="([^"]+)"/.exec(html)![1];
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
  assert.equal(claims.email, 'jo@example.com');
  const left = claims.exp - Date.now() / 1000;
  assert.ok(left > 0 && left <= 60, 'the sign-in token lasts at most a minute');
});

test('a new team never joins a channel made in Zulip itself, and moves off its channel once that is archived', async () => {
  const z = fakeZulip();
  Z.setZulipFetch(z.f);
  const owner = mkUser();
  z.channels.set('Sales', { id: 7, subs: new Set([1234]) });
  const team = createTeam(owner, 'Sales', { botIds: [mkBot(owner, 'Closer')] });
  const first = await Z.syncTeam(cfg, team);
  assert.equal(first.channelName, `Sales (${team.slice(-4)})`);
  assert.ok(!z.channels.get('Sales')!.subs.has(1), 'the existing channel was left alone');

  z.channels.get(first.channelName)!.archived = true;
  const second = await Z.syncTeam(cfg, team);
  assert.notEqual(second.channelId, first.channelId);
  assert.ok(!z.channels.get(second.channelName)!.archived);
});
