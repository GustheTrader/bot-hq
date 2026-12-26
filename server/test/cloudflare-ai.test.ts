/**
 * Cloudflare's AI tools (src/cloudflare-ai.ts): the page reader's fallback, screenshots, the backup model's address and
 * headers, and usage. Cloudflare and Firecrawl are both faked; no real request is made.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudflare-ai-test-'));
process.env.HOME = tmp;
process.env.DATA_DIR = tmp; // the Library is in here, not at the server's real path
process.env.SANDBOX_OUTSIDE_BOTS = '0';
process.env.ALLOWED_EMAILS = '';
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.FIRECRAWL_API_KEY = 'fc-test';
process.env.CLOUDFLARE_AI_ACCOUNT_ID = 'acc1';
process.env.CLOUDFLARE_AI_TOKEN = 'CFTOKEN';
process.env.CLOUDFLARE_AI_GATEWAY = 'bot-hq';

const cf = await import('../src/cloudflare-ai.js');
const web = await import('../src/websearch.js');
const { toolMap } = await import('../src/agent/tools.js');
const { readCapped } = await import('../src/lib/read-capped.js');
const { env } = await import('../src/env.js');
const { db, now } = await import('../src/db.js');
(await import('../src/agent/subagents.js')).initSubagents();
const { configApi } = await import('../src/routes-config.js');
const { createSession } = await import('../src/lib/auth.js');
const { Hono } = await import('hono');

type Sent = { url: string; body: any; headers: Record<string, string> };
let sent: Sent[] = [];
let answers: (() => Response)[] = [];
let waited: number[] = [];
let firecrawl = () => new Response('{}', { status: 403 });
cf.setCloudflareFetchForTests((async (url: any, init: any) => {
  sent.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null, headers: init.headers });
  return (answers.length > 1 ? answers.shift()! : answers[0])();
}) as typeof fetch);
cf.setCloudflareSleepForTests(async (ms) => { waited.push(ms); });
let firecrawlCalls = 0;
web.setFetchForTests((async () => { firecrawlCalls++; return firecrawl(); }) as typeof fetch);
web.setSleepForTests(async () => {});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => () => new Response(JSON.stringify(body), { status, headers });
const page = (text: string, meta: object = {}) => json({ success: true, result: text, meta: { status: 200, title: 'A page', finalUrl: 'https://site.example/end', ...meta } });
const jpeg = () => new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2]));

beforeEach(() => { sent = []; firecrawlCalls = 0; waited = []; answers = [page('hello')]; firecrawl = () => new Response('{}', { status: 403 }); process.env.CLOUDFLARE_AI_GATEWAY = 'bot-hq'; delete process.env.CLOUDFLARE_AI_MODEL; cf.clearUsageCacheForTests(); });

test('a page Firecrawl refuses is read in Cloudflare’s browser, without the metadata block', async () => {
  answers = [page('---\ntitle: "A page"\n---\n\nThe text.\n\n---\nstill text')];
  const out = await toolMap.get('web_read')!.impl({ url: 'https://site.example/start' }, {} as any);
  assert.equal(sent[0].url, 'https://api.cloudflare.com/client/v4/accounts/acc1/browser-rendering/markdown');
  assert.equal(sent[0].headers.Authorization, 'Bearer CFTOKEN');
  assert.equal(sent[0].body.url, 'https://site.example/start');
  assert.match(out.output, /^A page\nhttps:\/\/site\.example\/end/);
  assert.match(out.output, /The text\.\n\n---\nstill text$/);
  assert.doesNotMatch(out.output, /title:/);
});

test('a page Firecrawl can read never reaches Cloudflare; an empty one does', async () => {
  firecrawl = json({ data: { markdown: 'from firecrawl', metadata: { title: 'F' } } });
  assert.equal((await web.webRead('https://site.example/')).text, 'from firecrawl');
  assert.equal(sent.length, 0);
  firecrawl = json({ data: { markdown: ' ' } });
  assert.equal((await web.webRead('https://site.example/')).text, 'hello');
});

test('an error page is not passed off as the page, and both reasons are given', async () => {
  answers = [page('Not found', { status: 404 })];
  await assert.rejects(web.webRead('https://site.example/x'), /can't be read from here.*Cloudflare’s browser was tried too: The page answered 404/);
});

test('links with a login in them, and links that are not web pages, never reach Cloudflare', async () => {
  for (const u of ['https://user:pw@site.example/', 'file:///etc/passwd', 'nonsense']) await assert.rejects(web.webRead(u));
  assert.equal(sent.length, 0);
});

test('the free plan’s “one every 10 seconds” is waited out once, then reported', async () => {
  answers = [json({}, 429, { 'retry-after': '7' }), page('second try')];
  assert.equal((await web.webRead('https://site.example/')).text, 'second try');
  assert.deepEqual(waited, [7000]);
  answers = [json({}, 429)]; sent = [];
  await assert.rejects(web.webRead('https://site.example/'), /busy or today’s free minutes/);
  assert.equal(sent.length, 2);
});

test('a refused key names the permission it needs, never the key', async () => {
  answers = [json({ errors: [{ message: 'Authentication error' }] }, 401)];
  await assert.rejects(web.webRead('https://site.example/'), (e: Error) => /Browser Run: Edit/.test(e.message) && !e.message.includes('CFTOKEN'));
});

test('a screenshot is a real picture, asked for without bestAttempt, and limited per account', async () => {
  answers = [jpeg];
  const shot = await web.webScreenshot('usr_1', 'https://site.example/', true);
  assert.equal(shot.image[0], 0xff);
  assert.equal(sent[0].body.screenshotOptions.fullPage, true);
  assert.equal('bestAttempt' in sent[0].body, false, 'it would return a picture of the browser’s error page');
  for (let i = 0; i < 19; i++) await web.webScreenshot('usr_1', 'https://site.example/', false);
  await assert.rejects(web.webScreenshot('usr_1', 'https://site.example/', false), /20 screenshots this hour/);
  await web.webScreenshot('usr_2', 'https://site.example/', false);
  answers = [json({ ok: true })];
  await assert.rejects(web.webScreenshot('usr_3', 'https://site.example/', false), /did not return a picture/);
});

test('the bot’s screenshot is saved in its own Library', { skip: process.platform === 'win32' && 'the Library is written on Linux' }, async () => {
  answers = [jpeg];
  const out = await toolMap.get('web_screenshot')!.impl({ url: 'https://site.example/' }, { userId: 'usr_lib', botId: 'bot_lib' } as any);
  const file = /as (.+\/bot_lib\/screenshots\/site\.example .+\.jpg)$/.exec(out.output)![1];
  assert.ok(file.startsWith(`${env.onBox.files}/bot_lib/`));
  assert.equal(fs.readFileSync(file)[0], 0xff);
});

test('model requests are counted in the gateway without what was said; no gateway, no headers', () => {
  const t = cf.backupTarget()!;
  assert.equal(t.url, 'https://api.cloudflare.com/client/v4/accounts/acc1/ai/v1');
  assert.equal(t.model, '@cf/zai-org/glm-4.7-flash');
  assert.deepEqual(t.headers, { 'cf-aig-gateway-id': 'bot-hq', 'cf-aig-collect-log-payload': 'false', 'cf-aig-skip-cache': 'true' });
  delete process.env.CLOUDFLARE_AI_GATEWAY;
  assert.deepEqual(cf.backupTarget()!.headers, {});
});

test('the requests really sent for a model and an avatar tell the gateway to keep only the counts', async () => {
  answers = [json({ choices: [{ message: { content: 'ready' } }] })];
  assert.deepEqual(await cf.testCloudflare('model'), { ok: true, detail: 'answered “ready”' });
  answers = [json({ result: { image: '/9j/AA' } })];
  assert.equal((await cf.testCloudflare('avatar')).ok, true);
  assert.deepEqual(sent.map((x) => x.url), [
    'https://api.cloudflare.com/client/v4/accounts/acc1/ai/v1/chat/completions',
    'https://api.cloudflare.com/client/v4/accounts/acc1/ai/run/@cf/black-forest-labs/flux-1-schnell',
  ]);
  for (const x of sent) {
    assert.equal(x.headers['cf-aig-gateway-id'], 'bot-hq');
    assert.equal(x.headers['cf-aig-collect-log-payload'], 'false');
    assert.equal(x.headers['cf-aig-skip-cache'], 'true');
  }
  assert.equal(sent[0].headers.authorization, 'Bearer CFTOKEN');
  assert.equal(sent[0].body.model, '@cf/zai-org/glm-4.7-flash');
  assert.equal(sent[0].body.messages.length, 1);
  answers = [json({}, 403)];
  assert.match((await cf.testCloudflare('avatar')).detail, /Workers AI: Read/);
});

test('only public web addresses are opened, however a private one is written', () => {
  for (const u of ['http://localhost/', 'http://box/', 'http://app.localhost:5173/', 'http://nas.local/', 'http://db.internal./', 'http://127.0.0.1:8797/', 'http://2130706433/', 'http://0x7f.1/',
    'http://10.0.0.5/', 'http://172.20.1.1/', 'http://192.168.1.1/', 'http://169.254.169.254/latest/', 'http://100.100.1.1/', 'http://[::1]/', 'http://[fd00::1]/', 'http://[fe80::1]/', 'http://[::ffff:127.0.0.1]/']) {
    assert.throws(() => cf.pageUrl(u), /public web address/, u);
  }
  for (const u of ['https://example.com/', 'http://172.32.0.1/', 'http://8.8.8.8/', 'http://[2606:4700::1111]/', 'https://localhost.example.com/']) assert.ok(cf.pageUrl(u), u);
});

test('Reddit and Facebook links are refused before any request, also with a final dot', async () => {
  for (const u of ['https://reddit.com/r/x', 'https://www.reddit.com./r/x', 'https://facebook.com./x']) {
    await assert.rejects(web.webRead(u), /can't be opened/, u);
    await assert.rejects(web.webScreenshot('usr_dot', u, false), /can't be opened/, u);
  }
  assert.deepEqual([firecrawlCalls, sent.length], [0, 0], 'neither Firecrawl nor Cloudflare was asked');
  await web.webRead('https://site.example/');
  assert.equal(firecrawlCalls, 1, 'the counter does count');
});

test('an answer is cut at the cap even when it comes in one piece', async () => {
  assert.equal((await readCapped(new Response('x'.repeat(5000)), 100)).length, 100);
  assert.equal((await readCapped(new Response('short'), 100)).toString(), 'short');
});

test('only the owner of the Bots’ computer sees the setup or runs a test, and a bad request is a 400', async () => {
  for (const id of ['usr_owner', 'usr_other']) db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.com`, id, now());
  db.prepare("INSERT INTO bots(id,user_id,name,engine,created_at,updated_at) VALUES ('bot_p','usr_owner','P','primary',?,?)").run(now(), now());
  const signIn = new Hono();
  signIn.get('/:id', (c) => { createSession(c, c.req.param('id')); return c.text('ok'); });
  const as = async (id: string, url: string, body?: string) => configApi.request(url, {
    method: body === undefined ? 'GET' : 'POST', body,
    headers: { cookie: (await signIn.request(`/${id}`)).headers.get('set-cookie')!.split(';')[0], 'content-type': 'application/json' },
  });
  answers = [json({ result: [] })];
  assert.equal(((await (await as('usr_owner', '/computer/cloudflare')).json()) as any).status.ready, true);
  assert.deepEqual(await (await as('usr_other', '/computer/cloudflare')).json(), { status: null });
  assert.equal((await as('usr_other', '/computer/cloudflare/test', '{"what":"model"}')).status, 403);
  for (const body of ['null', '', '[]', '{"what":"all"}']) assert.equal((await as('usr_owner', '/computer/cloudflare/test', body)).status, 400, body);
  // Test pictures share the hourly drawing limit.
  answers = [json({ result: { image: '/9j/AA' } })]; sent = [];
  for (let i = 0; i < 30; i++) assert.equal((await as('usr_owner', '/computer/cloudflare/test', '{"what":"avatar"}')).status, 200);
  assert.equal((await as('usr_owner', '/computer/cloudflare/test', '{"what":"avatar"}')).status, 429);
  assert.equal(sent.length, 30);
});

test('only models Cloudflare hosts itself can be the backup', () => {
  for (const m of ['none', 'openai/gpt-5.5', '@cf/../x', '@cf/a/b/c']) { process.env.CLOUDFLARE_AI_MODEL = m; assert.equal(cf.backupTarget(), null, m); }
});

test('usage counts the last 24 hours and stops at the first older request', async () => {
  const at = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
  answers = [json({ result: [
    { created_at: at(1), success: true, tokens_in: 10, tokens_out: 5, cost: 0.01 },
    { created_at: at(2), success: false, tokens_in: 1, tokens_out: 0, cost: 0 },
    { created_at: at(30), success: true, tokens_in: 999, tokens_out: 999, cost: 9 },
  ] })];
  const s = await cf.cloudflareStatus();
  assert.deepEqual(s.usage, { requests: 2, failed: 1, tokens: 16, cost: 0.01, more: false });
  assert.match(sent[0].url, /\/ai-gateway\/gateways\/bot-hq\/logs\?/);
  assert.ok(!JSON.stringify(s).includes('CFTOKEN'));
});

test('a very busy day is reported as “at least”, and a refusal is explained', async () => {
  answers = [json({ result: Array.from({ length: 50 }, () => ({ created_at: new Date().toISOString(), success: true })) })];
  const s = await cf.cloudflareStatus();
  assert.deepEqual([s.usage!.requests, s.usage!.more, sent.length], [200, true, 4]);
  cf.clearUsageCacheForTests();
  answers = [json({}, 403)];
  assert.match((await cf.cloudflareStatus()).usageError!, /AI Gateway: Read/);
});
