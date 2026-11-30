/**
 * The Grok Bot panel is read-only and owner-scoped: it must refuse everyone else, never return a full client
 * IP, never return a key or hash, and be honest that steps are a counter and messages are not job-linked.
 *
 * Run: npm test -w server   (tsx --test test/*.test.ts)
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-panel-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.GROK_INTEGRATION_USER_ID = 'usr_owner';
after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows */ } });

const { db, now } = await import('../src/db.js');
const { grokPanelApi } = await import('../src/routes-grok-panel.js');

const t0 = now();
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_owner', 'o@e.test', 'Owner', t0);
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_other', 'x@e.test', 'Other', t0);
const bot = (id: string, user: string, name: string) =>
  db.prepare("INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,created_at,updated_at) VALUES (?,?,?,'','','','circle','blue','personal',?,?)").run(id, user, name, t0, t0);
bot('bot_thoth', 'usr_owner', 'Thoth');
bot('bot_other', 'usr_other', 'Someone else');

const job = (id: string, user: string, botId: string, title: string, text: string, status = 'completed') =>
  db.prepare("INSERT INTO grok_jobs(id,user_id,bot_id,generation,title,source_ref,status,created_at,started_at,finished_at,steps,last_step,pending_text,final_reply) VALUES (?,?,?,1,?,?,?,?,?,?,2,'thinking',?,?)")
    .run(id, user, botId, title, `src-${id}`, status, t0, t0 + 1000, t0 + 7000, text, 'done: ' + title);

job('job_1', 'usr_owner', 'bot_thoth', 'Bridge smoke test', 'Reply "bridge ok" and stop.\n\nSource: grokbot:smoke-1');
db.prepare("UPDATE grok_jobs SET payload_hash=? WHERE id='job_1'").run('HASH-SENTINEL-9f2a');
job('job_2', 'usr_owner', 'bot_thoth', 'Long brief', 'x'.repeat(9000));
job('job_secret', 'usr_other', 'bot_other', 'Not yours', 'other user brief');

db.prepare("INSERT INTO grok_outbox(job_id,event,message,status,attempts,next_at,created_at,delivered_at) VALUES ('job_1','completed','completed: bridge ok','delivered',1,?,?,?)").run(t0, t0, t0 + 7000);
db.prepare("INSERT INTO grok_outbox(job_id,event,message,status,attempts,next_at,created_at,last_error) VALUES ('job_2','needs_input','question: which one?','dead',10,?,?,'delivery failed')").run(t0, t0);
db.prepare("INSERT INTO grok_audit(at,ip,key_id,method,route,bot_id,source_ref,status,reason) VALUES (?,?,?,?,?,?,?,?,?)").run(t0, '203.0.113.9', 'KEYID-SENTINEL-77', 'POST', '/api/integrations/grok/jobs', 'bot_thoth', 'grokbot:smoke-1', 202, 'accepted');
db.prepare("INSERT INTO grok_audit(at,ip,method,route,status,reason) VALUES (?,?,?,?,?,?)").run(t0 + 5, '198.51.100.4', 'GET', '/api/integrations/grok/jobs/job_1', 200, null);
// A message the bridge appended to Thoth's thread, and one from a person that must not be listed.
const msg = (botId: string, text: string, from: object) => db.prepare("INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,1,(SELECT coalesce(max(seq),0)+1 FROM rows WHERE bot_id=?),1,'message',?,?)").run(botId, botId, JSON.stringify({ type: 'message', role: 'user', text, from }), t0);
msg('bot_thoth', 'Bridge smoke test\n\nReply "bridge ok" and stop.', { kind: 'bot', id: 'grok-bot', name: 'Grok Bot' });
msg('bot_thoth', 'just a normal chat line', { kind: 'human', id: 'usr_owner' });
msg('bot_thoth', 'L'.repeat(3000), { kind: 'bot', id: 'grok-bot', name: 'Grok Bot' });
msg('bot_other', 'other user grok message', { kind: 'bot', id: 'grok-bot', name: 'Grok Bot' });

const signIn = (userId: string) => {
  const token = `tk_${userId}`;
  db.prepare('INSERT OR REPLACE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(token, userId, now(), now() + 86_400_000);
  return { cookie: `grokbot_session=${token}` };
};
const call = (headers: Record<string, string> = {}, query = '') => grokPanelApi.request(`/transcript${query}`, { headers });

test('a request with no session is refused', async () => {
  const res = await call();
  assert.equal(res.status, 401);
});

test('someone who is not the bridge owner is refused, and sees none of it', async () => {
  const res = await call(signIn('usr_other'));
  assert.equal(res.status, 403);
  const text = await res.text();
  assert.ok(!text.includes('Bridge smoke test'), 'no job titles leak to a non-owner');
  assert.ok(!text.includes('grokbot:smoke-1'), 'no source refs leak to a non-owner');
});

test('a workspace member of the owner’s workspace is refused', async () => {
  // Their session carries the owner's id in `id`, which is exactly why the panel checks `actorId`.
  db.prepare('INSERT OR REPLACE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_member', 'm@e.test', 'Member', t0);
  db.prepare('INSERT OR REPLACE INTO workspace_members(user_id,workspace_id,added_at) VALUES (?,?,?)').run('usr_member', 'usr_owner', t0);
  const res = await call(signIn('usr_member'));
  assert.equal(res.status, 403);
  assert.ok(!(await res.text()).includes('Bridge smoke test'));
});

test('the owner sees their jobs, callbacks, messages and audit', async () => {
  const res = await call(signIn('usr_owner'));
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.deepEqual(body.jobs.map((j: any) => j.id).sort(), ['job_1', 'job_2']);
  assert.ok(!body.jobs.some((j: any) => j.id === 'job_secret'), 'another user’s job is not listed');
  const j1 = body.jobs.find((j: any) => j.id === 'job_1');
  assert.equal(j1.callbacks.length, 1);
  assert.equal(j1.callbacks[0].status, 'delivered');
  assert.equal(body.messages.length, 2, 'only the Grok Bot messages from this owner’s bot');
  assert.deepEqual(body.more, { jobs: false, messages: false, audit: false }, 'nothing is hidden on a full page');
  assert.equal(body.counts.jobs, 2);
  assert.equal(typeof body.messages[0].generation, 'number', 'generation travels with the message so keys stay unique');
  assert.equal(body.audit.length, 2);
});

test('a long brief is cut and flagged, a short one is not flagged', async () => {
  const body = (await (await call(signIn('usr_owner'))).json()) as any;
  const long = body.jobs.find((j: any) => j.id === 'job_2');
  assert.equal(long.brief.length, 4000);
  assert.equal(long.briefCut, true);
  const short = body.jobs.find((j: any) => j.id === 'job_1');
  assert.equal(short.briefCut, false, 'a brief under the cap is not reported as cut');
});

test('a long message is truncated and flagged, not dropped', async () => {
  const body = (await (await call(signIn('usr_owner'))).json()) as any;
  const long = body.messages.find((m: any) => m.text.startsWith('LLLL'));
  assert.ok(long, 'the 3,000-character message is in the payload');
  assert.equal(long.text.length, 2000);
  assert.equal(long.textCut, true);
});

test('no key id or payload hash is in the payload', async () => {
  const body = (await (await call(signIn('usr_owner'))).json()) as any;
  const json = JSON.stringify(body);
  assert.ok(!json.includes('HASH-SENTINEL-9f2a'), 'the job payload hash is not exposed');
  assert.ok(!json.includes('KEYID-SENTINEL-77'), 'the audit key id is not exposed');
});

test('client addresses are masked', async () => {
  const body = (await (await call(signIn('usr_owner'))).json()) as any;
  const ips = body.audit.map((a: any) => a.ip);
  assert.deepEqual(ips.sort(), ['198.51.x.x', '203.0.x.x']);
  assert.ok(!JSON.stringify(body).includes('203.0.113.9'), 'no full address anywhere in the payload');
});

test('the payload says what is missing rather than implying a trace', async () => {
  const body = (await (await call(signIn('usr_owner'))).json()) as any;
  assert.match(body.limitations.stepTrace, /no per-step log/i);
  assert.match(body.limitations.messageLink, /not tagged with a job id/i);
  assert.equal(body.jobs[0].steps, 2, 'a step count is what exists');
});

test('the page size is clamped, and a silly limit does not error', async () => {
  for (const q of ['?limit=0', '?limit=abc', '?limit=99999', '?limit=-3']) {
    const res = await call(signIn('usr_owner'), q);
    assert.equal(res.status, 200, q);
    const body = (await res.json()) as any;
    assert.ok(body.jobs.length <= 200, q);
  }
});

test('a fractional limit below one falls back instead of returning a zero-row page', async () => {
  const body = (await (await call(signIn('usr_owner'), '?limit=0.5')).json()) as any;
  assert.equal(body.jobs.length, 2, 'the default page is used');
  assert.equal(body.more.jobs, false);
});

test('a short page says older rows exist instead of pretending it is everything', async () => {
  const body = (await (await call(signIn('usr_owner'), '?limit=1')).json()) as any;
  assert.equal(body.jobs.length, 1);
  assert.equal(body.more.jobs, true, 'a second job exists beyond the page');
});

test('a malformed row body is skipped, not fatal', async () => {
  db.prepare("INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES ('bot_thoth',1,999,999,'message','not json at all',?)").run(t0);
  const res = await call(signIn('usr_owner'));
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.ok(!body.messages.some((m: any) => m.text === ''), 'the broken row is not shown as an empty message');
});

test('with the bridge unconfigured the panel is a 404, not an empty page', async () => {
  const saved = process.env.GROK_INTEGRATION_USER_ID;
  delete process.env.GROK_INTEGRATION_USER_ID;
  try {
    const res = await call(signIn('usr_owner'));
    assert.equal(res.status, 404);
  } finally {
    process.env.GROK_INTEGRATION_USER_ID = saved;
  }
});
