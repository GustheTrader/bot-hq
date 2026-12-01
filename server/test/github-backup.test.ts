import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-backup-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.GITHUB_BACKUP_DIR = path.join(dir, 'backups');
process.env.XAI_API_KEY = 'test';
process.env.COMPOSIO_API_KEY = 'test';
process.env.COMPUTER_PROVIDER = 'local';
process.env.SESSION_SECRET = 'test-secret';
process.env.ORGO_API_KEY = 'test';

const { db, now } = await import('../src/db.js');
const { newId } = await import('../src/lib/ids.js');
const G = await import('../src/github-backup.js');
// Production adds bots.hidden in a later migration; the memory banks query it.
try { db.exec('ALTER TABLE bots ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }

function mkUser(): string {
  const id = newId('usr');
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.com`, id, now());
  return id;
}
function mkBot(userId: string, name: string, extra: Record<string, unknown> = {}): string {
  const id = newId('bot');
  db.prepare("INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,kind,created_at,updated_at) VALUES (?,?,?,?,?,?,'circle','blue','personal',?,?,?)")
    .run(id, userId, name, extra.label ?? '', extra.description ?? '', extra.instructions ?? '', extra.kind ?? 'agent', now(), now());
  return id;
}
const msg = (botId: string, seq: number, role: string, text: string, at: number) =>
  db.prepare("INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,0,?,?,'message',?,?)").run(botId, seq, seq, JSON.stringify({ type: 'message', role, text }), at);

/** A fake gh/git: records every call and answers from `answer`. */
function fake(answer: (cmd: string, args: string[]) => Partial<{ code: number; stdout: string; stderr: string }> | undefined) {
  const calls: { cmd: string; args: string[]; env: Record<string, string>; cwd?: string }[] = [];
  G.setRunnerForTests(async (cmd, args, opts) => {
    calls.push({ cmd, args, env: opts.env, cwd: opts.cwd });
    const a = answer(cmd, args) ?? {};
    return { code: a.code ?? 0, stdout: a.stdout ?? '', stderr: a.stderr ?? '' };
  });
  return calls;
}
const gitArgs = (c: { args: string[] }) => c.args.slice(4); // after the two -c credential.helper settings

test('settings: defaults, checks, and the cron for each schedule', () => {
  const u = mkUser();
  assert.deepEqual(G.getConfig(u), { repo: 'bothq-backup', schedule: 'off', hour: 2, weekday: 0, timezone: 'UTC', include: { memory: true, hindsight: true, threads: true, skills: true, trace: false } });
  const c = G.saveConfig(u, { repo: 'my-bots', schedule: 'weekly', hour: 7, weekday: 1, timezone: 'America/Los_Angeles', include: { threads: false, junk: true } as any });
  assert.equal(c.repo, 'my-bots');
  assert.equal(c.include.threads, false);
  assert.equal(c.include.memory, true);
  assert.throws(() => G.saveConfig(u, { repo: '../evil' }), /repo name/);
  assert.throws(() => G.saveConfig(u, { repo: '..' }), /repo name/);
  assert.throws(() => G.saveConfig(u, { schedule: 'minutely' }), /off, hourly, daily or weekly/);
  assert.throws(() => G.saveConfig(u, { hour: 24 }), /0-23/);
  assert.throws(() => G.saveConfig(u, { timezone: 'Mars/Base' }), /time zone/);
  assert.equal(G.cronFor({ schedule: 'off', hour: 2, weekday: 0 }), null);
  assert.equal(G.cronFor({ schedule: 'hourly', hour: 2, weekday: 0 }), '0 * * * *');
  assert.equal(G.cronFor({ schedule: 'daily', hour: 7, weekday: 0 }), '0 7 * * *');
  assert.equal(G.cronFor({ schedule: 'weekly', hour: 7, weekday: 1 }), '0 7 * * 1');
});

test('the files: one folder per bot with settings, memories, skills and monthly threads; secrets withheld', () => {
  const u = mkUser();
  const sam = mkBot(u, 'Sam', { label: 'Lead scout', instructions: 'Find leads.\nAPI key: sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' });
  mkBot(u, 'sam'); // cleans up to the same folder name
  mkBot(u, 'Web crew', { kind: 'team' });
  db.prepare('INSERT INTO memories(id,bot_id,text,created_at) VALUES (?,?,?,?)').run(newId('mem'), sam, 'Prefers Reno leads', Date.UTC(2026, 10, 1));
  db.prepare('INSERT INTO skills(id,bot_id,name,body,created_at) VALUES (?,?,?,?,?)').run(newId('skl'), sam, 'Score/leads', 'Score 0-100.', now());
  msg(sam, 1, 'user', 'Find patio jobs', Date.UTC(2026, 9, 30, 9, 0));
  msg(sam, 2, 'assistant', 'Found 3.', Date.UTC(2026, 10, 2, 10, 0));
  db.prepare("INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,0,3,3,'tool','{}',?)").run(sam, now());

  const files = G.botFiles(u, { memory: true, hindsight: true, threads: true, skills: true });
  const keys = [...files.keys()].sort();
  assert.ok(keys.includes('bots/Sam/bot.md'));
  assert.ok(keys.some((k) => /^bots\/sam \(\w{1,6}\)\/bot\.md$/.test(k)), 'a second "sam" gets an id piece');
  assert.ok(keys.includes('bots/Web crew/bot.md'));
  assert.ok(keys.includes('bots/Sam/skills/Score-leads.md'), 'skill names are made file-safe');
  assert.deepEqual(keys.filter((k) => k.startsWith('bots/Sam/threads/')), ['bots/Sam/threads/2026-10.md', 'bots/Sam/threads/2026-11.md']);
  const bot = files.get('bots/Sam/bot.md')!;
  assert.match(bot, /label: "Lead scout"/);
  assert.match(bot, /Find leads\./);
  assert.doesNotMatch(bot, /sk-ant-api03/, 'a key in the instructions is withheld');
  assert.match(bot, /\[withheld: looked like a key or token\]/);
  assert.match(files.get('bots/Sam/memories.md')!, /- Prefers Reno leads \(2026-11-01\)/);
  assert.match(files.get('bots/Sam/threads/2026-10.md')!, /### 2026-10-30 09:00 · You\n\nFind patio jobs/);
  assert.match(files.get('bots/Sam/threads/2026-11.md')!, /· Sam\n\nFound 3\./);
  assert.match(files.get('bots/Web crew/bot.md')!, /kind: team/);

  const none = G.botFiles(u, { memory: false, hindsight: false, threads: false, skills: false });
  assert.deepEqual([...none.keys()].filter((k) => !k.endsWith('/bot.md')), [], 'only bot.md when everything else is off');
});

test('a backup: private repo made if missing, files written, committed with the GitHub noreply address, pushed', async () => {
  const u = mkUser();
  mkBot(u, 'Builder');
  G.saveConfig(u, { repo: 'bots-backup' });
  fs.mkdirSync(G.ghDir(u), { recursive: true }); // as after connecting
  let exported = 0;
  G.setHindsightExportForTests(async (vault) => { exported++; fs.mkdirSync(path.join(vault, 'Memory'), { recursive: true }); fs.writeFileSync(path.join(vault, 'Memory', 'Ontology.md'), 'x'); return { banks: [], removed: 0, kept: [] }; });
  const calls = fake((cmd, args) => {
    if (cmd === 'gh' && args[0] === 'api') return { stdout: 'octo 42\n' };
    if (cmd === 'gh' && args[0] === 'repo' && args[1] === 'view') return { code: 1, stderr: 'GraphQL: Could not resolve to a Repository with the name' };
    if (cmd === 'git' && gitArgs({ args })[0] === 'fetch') return { code: 128, stderr: "fatal: couldn't find remote ref main" };
    if (cmd === 'git' && gitArgs({ args })[0] === 'diff') return { code: 1 }; // there are changes
    if (cmd === 'git' && gitArgs({ args })[0] === 'rev-parse') return { stdout: 'abc1234\n' };
    return undefined;
  });
  const last = await G.runBackup(u);
  assert.equal(last.status, 'ok');
  assert.equal(last.commit, 'abc1234');
  assert.equal(exported, 1);
  const seq = calls.map((c) => (c.cmd === 'git' ? `git ${gitArgs(c)[0]}` : `gh ${c.args.slice(0, 2).join(' ')}`));
  assert.deepEqual(seq, ['gh api user', 'gh repo view', 'gh repo create', 'git init', 'git remote', 'git fetch', 'git add', 'git diff', 'git commit', 'git push', 'git rev-parse']);
  const create = calls.find((c) => c.cmd === 'gh' && c.args[1] === 'create')!;
  assert.ok(create.args.includes('--private') && create.args.includes('octo/bots-backup'));
  // Every call uses this person's own gh sign-in folder; git uses only it as a credential helper.
  assert.ok(calls.every((c) => c.env.GH_CONFIG_DIR === G.ghDir(u)));
  const g = calls.find((c) => c.cmd === 'git')!;
  assert.deepEqual(g.args.slice(0, 4), ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential']);
  const commit = calls.find((c) => c.cmd === 'git' && gitArgs(c)[0] === 'commit')!;
  assert.equal(commit.env.GIT_AUTHOR_EMAIL, '42+octo@users.noreply.github.com');
  assert.deepEqual(gitArgs(calls.find((c) => c.cmd === 'git' && gitArgs(c)[0] === 'push')!), ['push', '-q', 'origin', 'HEAD:main']);
  const repo = G.repoDir(u);
  assert.ok(fs.existsSync(path.join(repo, 'bots', 'Builder', 'bot.md')));
  assert.match(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), /Backups of octo's bots/);
  const st = await G.status(u);
  assert.equal(st.connected, 'octo');
  assert.equal(st.repoUrl, 'https://github.com/octo/bots-backup');
  assert.equal(st.last?.status, 'ok');
  G.setHindsightExportForTests(null);
});

test('a public repo is never pushed to; nothing changed is "unchanged"; not connected is refused', async () => {
  const u = mkUser();
  mkBot(u, 'Writer');
  G.saveConfig(u, { include: { hindsight: false } });
  fs.mkdirSync(G.ghDir(u), { recursive: true });
  let calls = fake((cmd, args) => {
    if (cmd === 'gh' && args[0] === 'api') return { stdout: 'octo 42' };
    if (cmd === 'gh' && args[1] === 'view') return { stdout: JSON.stringify({ isPrivate: false, url: 'https://github.com/octo/bothq-backup' }) };
    return undefined;
  });
  await assert.rejects(G.runBackup(u), /is public\. Backups only go to a private repo/);
  assert.ok(!calls.some((c) => c.cmd === 'git'), 'no git command at all');
  assert.equal((await G.status(u)).last?.status, 'error');

  calls = fake((cmd, args) => {
    if (cmd === 'gh' && args[0] === 'api') return { stdout: 'octo 42' };
    if (cmd === 'gh' && args[1] === 'view') return { stdout: JSON.stringify({ isPrivate: true }) };
    return undefined; // fetch ok, reset ok, diff --quiet exits 0: nothing changed
  });
  const last = await G.runBackup(u);
  assert.equal(last.status, 'unchanged');
  assert.ok(!calls.some((c) => c.cmd === 'git' && ['commit', 'push'].includes(gitArgs(c)[0])));
  assert.ok(calls.some((c) => c.cmd === 'git' && gitArgs(c)[0] === 'reset'), 'starts from what is on GitHub');

  const stranger = mkUser();
  fake(() => undefined);
  await assert.rejects(G.runBackup(stranger), /Connect GitHub first/);
  G.setRunnerForTests(null);
});

test('GET/PUT /api/backups and /run: signed out refused; settings saved; run needs a connection', async () => {
  const { backupsApi } = await import('../src/routes-backups.js');
  const { Hono } = await import('hono');
  assert.equal((await backupsApi.request('/')).status, 401);
  const u = mkUser();
  const app = new Hono();
  app.use('*', async (c: any, next) => { c.set('user', { id: u }); await next(); });
  const sub = new Hono();
  (backupsApi as any).routes.filter((r: any) => r.method !== 'ALL').forEach((r: any) => (sub as any).on(r.method, r.path, r.handler));
  app.route('/b', sub);
  fake(() => ({ code: 1, stderr: 'not logged in' }));
  const st = await (await app.request('/b')).json() as any;
  assert.equal(st.connected, null);
  const put = await app.request('/b', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ schedule: 'daily', hour: 6 }) });
  assert.equal(put.status, 200);
  assert.equal(((await put.json()) as any).config.schedule, 'daily');
  assert.equal((await app.request('/b', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hour: 99 }) })).status, 400);
  assert.equal((await app.request('/b/run', { method: 'POST' })).status, 409, 'not connected');
  G.setRunnerForTests(null);
});

test('keys in names, labels and authors are withheld; same-named bots never share a folder', () => {
  const u = mkUser();
  mkBot(u, 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', { label: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' });
  mkBot(u, 'X'); mkBot(u, 'x'); mkBot(u, 'x');
  const files = G.botFiles(u, { memory: false, hindsight: false, threads: false, skills: false });
  const all = [...files.entries()].map(([k, v]) => k + '\n' + v).join('\n');
  assert.doesNotMatch(all, /ghp_abcdef|sk-ant-api03/, 'no key in a path, a name or a label');
  const folders = [...files.keys()].map((k) => k.split('/')[1]);
  assert.equal(new Set(folders.map((f) => f.toLowerCase())).size, folders.length, 'every folder distinct');
  assert.ok(folders.some((f) => /^bot \w+$/.test(f)), 'a key-like name uses the id instead');
});

test('turning Hindsight off removes only notes Bot HQ wrote; a symbolic link in the repo is refused', () => {
  const root = fs.mkdtempSync(path.join(dir, 'mem-'));
  const mem = path.join(root, 'Memory', 'Bots', 'Sam');
  fs.mkdirSync(mem, { recursive: true });
  fs.writeFileSync(path.join(mem, 'gen.md'), '---\ntype: person\ngenerated: bot-hq\n---\n# Gen\n');
  fs.writeFileSync(path.join(root, 'Memory', 'mine.md'), '# My own note\n');
  G.removeGenerated(path.join(root, 'Memory'));
  assert.ok(!fs.existsSync(path.join(mem, 'gen.md')));
  assert.ok(!fs.existsSync(path.join(root, 'Memory', 'Bots')), 'emptied folders go too');
  assert.ok(fs.existsSync(path.join(root, 'Memory', 'mine.md')), "someone's own note stays");

  fs.mkdirSync(path.join(root, '.git', 'x'), { recursive: true });
  G.assertNoLinks(root); // fine without links
  try { fs.symlinkSync('/etc', path.join(root, 'bots')); } catch (e: any) {
    if (process.platform === 'win32' && (e?.code === 'EPERM' || e?.code === 'EACCES')) return; // no symlink rights on this Windows account
    throw e;
  }
  assert.throws(() => G.assertNoLinks(root), /symbolic link at bots/);
});

test("an existing repo's default branch is used for fetch and push", async () => {
  const u = mkUser();
  mkBot(u, 'Builder');
  G.saveConfig(u, { include: { hindsight: false } });
  fs.mkdirSync(G.ghDir(u), { recursive: true });
  const calls = fake((cmd, args) => {
    if (cmd === 'gh' && args[0] === 'api') return { stdout: 'octo 42' };
    if (cmd === 'gh' && args[1] === 'view') return { stdout: JSON.stringify({ isPrivate: true, defaultBranchRef: { name: 'trunk' } }) };
    if (cmd === 'git' && gitArgs({ args })[0] === 'diff') return { code: 1 };
    return undefined;
  });
  await G.runBackup(u);
  assert.deepEqual(gitArgs(calls.find((c) => c.cmd === 'git' && gitArgs(c)[0] === 'fetch')!), ['fetch', '-q', 'origin', 'trunk']);
  assert.deepEqual(gitArgs(calls.find((c) => c.cmd === 'git' && gitArgs(c)[0] === 'push')!), ['push', '-q', 'origin', 'HEAD:trunk']);
  G.setRunnerForTests(null);
});

test.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* the database may still be open on Windows */ } });
