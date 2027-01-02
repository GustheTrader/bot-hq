import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// This process runs without DATA_DIR or CONFIG_FILE, so importing the profile loads the legacy layout.
delete process.env.DATA_DIR; delete process.env.CONFIG_FILE;
const P = await import('../src/profile.js');

const serverDir = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const srcUrl = pathToFileURL(path.join(serverDir, 'src') + '/').href;
const tsx = path.resolve(serverDir, '../node_modules/.bin/tsx');
const made: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

/** Run a TypeScript snippet in a fresh process with exactly `env` (plus PATH): `src` is the server's src/ URL. */
function probe(env: Record<string, string>, body: string) {
  const dir = tmp();
  const file = path.join(dir, 'probe.mts');
  fs.writeFileSync(file, `const src = ${JSON.stringify(srcUrl)};\nconst honoUrl = ${JSON.stringify(import.meta.resolve('hono'))};\n${body}\n`);
  const r = spawnSync(tsx, [file], { cwd: serverDir, env: { PATH: process.env.PATH!, ...env }, encoding: 'utf8', timeout: 60_000 });
  const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT '));
  return { status: r.status, stderr: r.stderr, out: line ? JSON.parse(line.slice(7)) : null };
}

// ---------------------------------------------------------------- config.json

test('config values become environment strings; keys are env names, any case', () => {
  const v = P.parseConfig(JSON.stringify({ mode: 'local', PORT: 8797, Dev_Login: true, HQ_LOCAL: false, EXTRA_MCP_SERVERS: { x: { url: 'u' } }, SKIP: null }), '/c.json');
  assert.deepEqual(v, { MODE: 'local', PORT: '8797', DEV_LOGIN: '1', HQ_LOCAL: '0', EXTRA_MCP_SERVERS: '{"x":{"url":"u"}}' });
});

test('a bad config file is refused with a message that names the file and the problem', () => {
  assert.throws(() => P.parseConfig('{"PORT": 8797,}', '/d/config.json'), (e: any) => e instanceof P.ProfileError && /\/d\/config\.json is not valid JSON/.test(e.message));
  assert.throws(() => P.parseConfig('[1,2]', '/d/config.json'), /must hold one JSON object/);
  assert.throws(() => P.parseConfig('"x"', '/d/config.json'), /must hold one JSON object/);
  assert.throws(() => P.parseConfig('{"DATA_DIR": "/x"}', '/d/config.json'), /DATA_DIR cannot be set from the config file/);
  assert.throws(() => P.parseConfig('{"config_file": "/x"}', '/d/config.json'), /CONFIG_FILE cannot be set/);
  assert.throws(() => P.parseConfig('{"mode": "local", "MODE": "cloud"}', '/d/config.json'), /MODE is given twice/);
  assert.throws(() => P.parseConfig('{"not a name": 1}', '/d/config.json'), /is not a setting name/);
});

test('precedence: environment > config file > default', () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify({ PORT: 9001, MODE: 'local', BUILDFLOW_URL: 'http://bf' }));
  const e: Record<string, string | undefined> = { DATA_DIR: d, PORT: '9002' };
  const r = P.applyConfig(e);
  assert.equal(r.file, path.join(d, 'config.json'));
  assert.deepEqual(r.applied.sort(), ['BUILDFLOW_URL', 'MODE']);
  assert.equal(e.PORT, '9002', 'the environment wins');
  assert.equal(e.BUILDFLOW_URL, 'http://bf', 'the file fills what the environment lacks');
  const p = P.resolveProfile(e, r.file, r.applied);
  assert.equal(p.mode, 'local');
  assert.equal(P.resolveProfile({}).mode, 'cloud', 'default mode');
});

test('CONFIG_FILE names the file instead of $DATA_DIR/config.json, and must exist', () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify({ PORT: 1 }));
  const other = path.join(d, 'other.json');
  fs.writeFileSync(other, JSON.stringify({ PORT: 2 }));
  const e: Record<string, string | undefined> = { DATA_DIR: d, CONFIG_FILE: other };
  P.applyConfig(e);
  assert.equal(e.PORT, '2');
  assert.throws(() => P.applyConfig({ CONFIG_FILE: path.join(d, 'missing.json') }), /missing\.json could not be read: it does not exist/);
  // $DATA_DIR/config.json is optional.
  assert.deepEqual(P.applyConfig({ DATA_DIR: tmp() }), { file: null, applied: [] });
  // Without DATA_DIR or CONFIG_FILE no file is read at all (the Zo server).
  assert.deepEqual(P.applyConfig({}), { file: null, applied: [] });
});

test('MODE must be local or cloud', () => {
  assert.equal(P.parseMode(undefined), 'cloud');
  assert.equal(P.parseMode(' Local '), 'local');
  assert.throws(() => P.parseMode('desktop'), /MODE must be "local" or "cloud", not "desktop"/);
  assert.throws(() => P.resolveProfile({ MODE: 'prod' }), P.ProfileError);
});

// ---------------------------------------------------------------- layouts

test('legacy defaults are exactly today\'s Zo paths', () => {
  const p = P.resolveProfile({});
  assert.equal(p.legacy, true);
  assert.equal(p.dataDir, null);
  // What env.ts, activity.ts and provider-keys.ts computed before the profile existed (they sit beside profile.ts).
  const was = (rel: string) => new URL(rel, srcUrl);
  assert.equal(p.paths.db, was('../../data/grokbot.db').pathname);
  assert.equal(p.paths.engines, was('../../data/engines').pathname);
  assert.equal(p.paths.macroAuth, was('../../data/macro-auth').pathname);
  assert.equal(p.paths.deploy, fileURLToPath(was('../../data/deploy')));
  assert.equal(p.paths.providerKeys, fileURLToPath(was('../../data/provider-keys.json')));
  assert.equal(p.paths.db, path.resolve(serverDir, '../data/grokbot.db'), 'the repository data/ folder');
  assert.equal(p.paths.files, '/root/grokbot/files');
  assert.equal(p.paths.profiles, '/root/grokbot/profiles');
  assert.equal(p.paths.localScreens, '/root/grokbot/local-screens');
  assert.equal(p.paths.workspace, '/home/workspace');
  assert.equal(p.paths.projects, '/home/workspace/Projects');
  assert.equal(p.paths.skillsZo, '/home/workspace/Skills');
  assert.equal(p.paths.skillsAnthropic, '/home/workspace/Skills-anthropic/skills');
  assert.equal(p.paths.skillsPacks, '/home/workspace/Skills-packs');
  assert.equal(p.paths.dataCatalog, '/home/workspace/Projects/dsh-envopt/bench/catalog.sqlite');
  assert.equal(p.paths.desk, '/opt/hq');
  assert.equal(p.paths.deskLogs, '/var/log/hq');
  assert.equal(p.paths.hermesHome, path.join(os.homedir(), '.hermes'));
  assert.equal(p.paths.t3Versions, '/root/.t3/runtime/versions');
  assert.equal(p.paths.homeFallback, '/root');
});

test('with DATA_DIR everything lives under it', () => {
  const d = path.join(tmp(), 'bothq');
  const p = P.resolveProfile({ DATA_DIR: d, HOME: '/home/someone' });
  assert.equal(p.legacy, false);
  assert.equal(p.dataDir, d);
  const under: Record<string, string> = {
    db: 'grokbot.db', engines: 'engines', macroAuth: 'macro-auth', deploy: 'deploy', providerKeys: 'provider-keys.json',
    files: 'files', profiles: 'profiles', localScreens: 'local-screens', workspace: 'workspace', projects: 'workspace/Projects',
    skillsZo: 'workspace/Skills', skillsAnthropic: 'workspace/Skills-anthropic/skills', skillsPacks: 'workspace/Skills-packs',
    dataCatalog: 'workspace/Projects/dsh-envopt/bench/catalog.sqlite', desk: 'desk', deskLogs: 'desk/logs', hermesHome: 'hermes',
    secrets: 'secrets', services: 'services',
  };
  for (const [k, rel] of Object.entries(under)) assert.equal((p.paths as any)[k], path.join(d, rel), k);
  assert.equal(p.paths.t3Versions, '/home/someone/.t3/runtime/versions', "T3's own install, not data");
  assert.equal(p.paths.homeFallback, '/home/someone');
  assert.equal(P.resolveProfile({ DATA_DIR: 'rel/dir' }).dataDir, path.resolve('rel/dir'), 'a relative DATA_DIR is made absolute');
  assert.ok(!fs.existsSync(d), 'resolving creates nothing');
  P.loadProfile({ DATA_DIR: d });
  assert.equal(fs.statSync(d).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(d, 'secrets')).mode & 0o777, 0o700);
});

test('paths on a remote (Orgo) computer stay today\'s; only a local box follows DATA_DIR', () => {
  const zo = { files: '/root/grokbot/files', profiles: '/root/grokbot/profiles', desk: '/opt/hq', deskLogs: '/var/log/hq' };
  const legacy = P.resolveProfile({});
  const d = tmp();
  const data = P.resolveProfile({ DATA_DIR: d });
  assert.deepEqual(P.boxPaths(false, legacy), zo);
  assert.deepEqual(P.boxPaths(true, legacy), zo, 'legacy + local box (Zo today)');
  assert.deepEqual(P.boxPaths(false, data), zo, 'the remote computer does not know this server\'s DATA_DIR');
  const a37 = { ...zo, files: '/home/node/grokbot/files', profiles: '/home/node/grokbot/profiles' };
  assert.deepEqual(P.boxPaths(false, legacy, '/home/node/grokbot'), a37, 'Agent37: the box root, desk unchanged');
  assert.deepEqual(P.boxPaths(false, data, '/home/node/grokbot'), a37, 'Agent37 ignores the DATA_DIR of this server');
  assert.deepEqual(P.boxPaths(true, data), { files: path.join(d, 'files'), profiles: path.join(d, 'profiles'), desk: path.join(d, 'desk'), deskLogs: path.join(d, 'desk', 'logs') });
});

test('shell paths are left alone unless they need quoting', () => {
  assert.equal(P.shellPath('/root/grokbot/files/bot_1'), '/root/grokbot/files/bot_1');
  // POSIX: close the quote, an escaped quote, reopen. One backslash in the string.
  assert.equal(P.shellPath("/data/my bots/it's"), "'/data/my bots/it'" + '\\' + "''s'");
  // And the shell reads each one back as exactly the path, running nothing.
  for (const p of ["/data/my bots/it's", '/d/$(touch pwned)', '/d/`id`', '/d/a"b', "/d/'", '/d/x\\y', '/d/*']) {
    const r = spawnSync('bash', ['-c', `printf %s ${P.shellPath(p)}`], { cwd: tmp(), encoding: 'utf8' });
    assert.equal(r.stdout, p);
  }
});

test('the session secret is generated once, kept 0600, and reused', () => {
  const d = tmp();
  const p = P.loadProfile({ DATA_DIR: d });
  const a = P.persistentSecret('session_secret', p);
  assert.ok(a.length >= 40);
  const file = path.join(d, 'secrets', 'session_secret');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(P.persistentSecret('session_secret', p), a);
  assert.equal(P.persistentSecret('session_secret', P.resolveProfile({ DATA_DIR: d })), a, 'a new process reads the same secret');
  assert.throws(() => P.persistentSecret('session_secret', P.resolveProfile({})), /generated secrets need DATA_DIR/);
});

// ---------------------------------------------------------------- whole-process behaviour

test('env.ts boots with only DATA_DIR set: keys optional, secret persisted, screens local', () => {
  const d = tmp();
  const home = tmp();
  const body = `const { env } = await import(src + 'env.ts');
console.log('RESULT ' + JSON.stringify({ port: env.port, mode: env.mode, dataDir: env.dataDir, db: env.dbPath, engines: env.enginesDir,
  hermes: env.hermesHome, screens: env.localScreensDir, xai: env.xaiKey, composio: env.composioKey, provider: env.computerProvider,
  localBox: env.localBox, secret: env.sessionSecret }));`;
  const r = probe({ DATA_DIR: d, HOME: home }, body);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.out.port, 8787);
  assert.equal(r.out.mode, 'cloud');
  assert.equal(r.out.dataDir, d);
  assert.equal(r.out.db, path.join(d, 'grokbot.db'));
  assert.equal(r.out.engines, path.join(d, 'engines'));
  assert.equal(r.out.hermes, path.join(d, 'hermes'));
  assert.equal(r.out.screens, path.join(d, 'local-screens'));
  assert.equal(r.out.xai, '');
  assert.equal(r.out.composio, '');
  assert.equal(r.out.provider, 'local', 'Orgo needs a key, so a fresh data folder uses this machine');
  assert.equal(r.out.localBox, true);
  assert.equal(r.out.secret, fs.readFileSync(path.join(d, 'secrets', 'session_secret'), 'utf8').trim());
  // A second start keeps the same secret, so sign-ins and bot tokens survive restarts.
  assert.equal(probe({ DATA_DIR: d, HOME: home }, body).out.secret, r.out.secret);
  // config.json settings apply; the environment still wins.
  fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify({ mode: 'local', PORT: 8899, SESSION_SECRET: 'from-config', COMPUTER_PROVIDER: 'orgo', ORGO_API_KEY: 'k' }));
  const c = probe({ DATA_DIR: d, HOME: home, PORT: '8900' }, body);
  assert.equal(c.status, 0, c.stderr);
  assert.equal(c.out.port, 8900);
  assert.equal(c.out.mode, 'local');
  assert.equal(c.out.secret, 'from-config');
  assert.equal(c.out.provider, 'orgo');
});

test('legacy (no DATA_DIR) keeps today\'s hard requirements and defaults', () => {
  const home = tmp();
  const body = `const { env } = await import(src + 'env.ts');
console.log('RESULT ' + JSON.stringify({ db: env.dbPath, provider: env.computerProvider, hermes: env.hermesHome, screens: env.localScreensDir, dataDir: env.dataDir, mode: env.mode }));`;
  const missing = probe({ HOME: home }, body);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Missing env XAI_API_KEY/);
  const noSecret = probe({ HOME: home, XAI_API_KEY: 'x', COMPOSIO_API_KEY: 'c', COMPUTER_PROVIDER: 'local' }, body);
  assert.match(noSecret.stderr, /Missing env SESSION_SECRET/);
  const orgoNoKey = probe({ HOME: home, XAI_API_KEY: 'x', COMPOSIO_API_KEY: 'c', SESSION_SECRET: 's' }, body);
  assert.match(orgoNoKey.stderr, /Missing env ORGO_API_KEY/, 'orgo stays the legacy default');
  const ok = probe({ HOME: home, XAI_API_KEY: 'x', COMPOSIO_API_KEY: 'c', SESSION_SECRET: 's', COMPUTER_PROVIDER: 'local' }, body);
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(ok.out, {
    db: new URL('../../data/grokbot.db', srcUrl + 'env.ts').pathname,
    provider: 'local', hermes: path.join(home, '.hermes'), screens: '/root/grokbot/local-screens', dataDir: null, mode: 'cloud',
  });
});

test('legacy: the modules that held Zo paths still use exactly those paths', () => {
  // DB_PATH only so that importing these modules (projects.ts opens the database) leaves the checkout's data/ alone.
  const env = { HOME: tmp(), XAI_API_KEY: 'x', COMPOSIO_API_KEY: 'c', SESSION_SECRET: 's', COMPUTER_PROVIDER: 'local', DB_PATH: path.join(tmp(), 'g.db') };
  const body = `const W = await import(src + 'workspace.ts');
const C = await import(src + 'code-workspace.ts');
const F = await import(src + 'dataplane/fs.ts');
const S = await import(src + 'skill-library.ts');
const P = await import(src + 'profile.ts');
const { env } = await import(src + 'env.ts');
let msg = ''; try { C.resolveProjectFolder('relative'); } catch (e) { msg = e.message; }
console.log('RESULT ' + JSON.stringify({ projects: W.projectsDir(), roots: C.codeRoots(), data: F.defaultConfig(P.boxPaths(env.localBox).files),
  skills: S.defaultRoots(), msg, box: P.boxPaths(env.localBox) }));`;
  const r = probe(env, body);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.out.projects, '/home/workspace/Projects');
  assert.deepEqual(r.out.roots, ['/home/workspace']);
  assert.deepEqual(r.out.data.roots, { workspace: '/home/workspace', cloud: '/mnt/cloud', pub: '/mnt/pub', library: '/root/grokbot/files' });
  assert.equal(r.out.data.catalog, '/home/workspace/Projects/dsh-envopt/bench/catalog.sqlite');
  assert.equal(r.out.skills.zo, '/home/workspace/Skills');
  assert.equal(r.out.skills.anthropic, '/home/workspace/Skills-anthropic/skills');
  assert.equal(r.out.msg, 'The folder must be a full path, like /home/workspace/Projects/pricing.');
  assert.deepEqual(r.out.box, { files: '/root/grokbot/files', profiles: '/root/grokbot/profiles', desk: '/opt/hq', deskLogs: '/var/log/hq' });
});

test('an invalid MODE or a broken config.json stops the process with a clear message', () => {
  const d = tmp();
  const body = `await import(src + 'env.ts'); console.log('RESULT {}');`;
  const bad = probe({ DATA_DIR: d, MODE: 'desktop' }, body);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /\[profile\] refusing to start: MODE must be "local" or "cloud", not "desktop"/);
  fs.writeFileSync(path.join(d, 'config.json'), '{"PORT": 8797');
  const broken = probe({ DATA_DIR: d }, body);
  assert.notEqual(broken.status, 0);
  assert.match(broken.stderr, new RegExp(`refusing to start: config file ${path.join(d, 'config.json').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is not valid JSON`));
});

test('the profile loads before the start-up guard, so the guard sees PORT from config.json', () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify({ PORT: 9911 }));
  const r = probe({ DATA_DIR: d, GROK_BRIDGE_PORT: '9911' }, `await import(src + 'grok-guard.ts'); console.log('RESULT {}');`);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /GROK_BRIDGE_PORT must differ from the main PORT/);
});

test('auto-deploy keeps its state in $DATA_DIR/deploy when DATA_DIR is set', async () => {
  // @ts-ignore: a plain script, outside the server's TypeScript project
  const D = await import('../../scripts/auto-deploy.mjs');
  const root = tmp();
  const saved = process.env.DATA_DIR;
  try {
    delete process.env.DATA_DIR;
    assert.equal(D.makeSteps({ root }).stateDir, path.join(root, 'data', 'deploy'));
    const d = tmp();
    process.env.DATA_DIR = d;
    assert.equal(D.makeSteps({ root }).stateDir, path.join(d, 'deploy'));
  } finally {
    if (saved === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = saved;
  }
});

test('with DATA_DIR and no keys, Composio and xAI fail at use time with a clear message, not at import', () => {
  const d = tmp();
  const r = probe({ DATA_DIR: d, HOME: tmp() }, `const C = await import(src + 'composio.ts');
await import(src + 'voice.ts');
let catalog = '', direct = '';
try { await C.catalog(); } catch (e) { catalog = e.message; }
try { C.composio.connectedAccounts; } catch (e) { direct = e.message; }
console.log('RESULT ' + JSON.stringify({ enabled: C.composioEnabled(), tools: await C.composioTools('u1'), catalog, direct }));`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.out.enabled, false);
  assert.deepEqual(r.out.tools, []);
  assert.match(r.out.catalog, /COMPOSIO_API_KEY is missing/);
  assert.match(r.out.direct, /COMPOSIO_API_KEY is missing/);
  assert.ok(fs.existsSync(path.join(d, 'grokbot.db')), 'the database is created in the data folder');
});

// ---------------------------------------------------------------- review fixes (PR #83)

/** Probe code: the computer's owner (a primary bot) with a session; leaves `cookie` for app.request. */
const SIGN_IN = `const { db, now } = await import(src + 'db.ts');
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u-own', 'o@example.com', 'Owner', now());
db.prepare('INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,is_primary,created_at,updated_at,engine) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
  .run('bot-own', 'u-own', 'Gus', '', '', '', 'blob', 'blue', 'personal', 1, now(), now(), 'primary');
db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run('tok-own', 'u-own', now(), now() + 3600_000);
const cookie = 'grokbot_session=tok-own';`;

test('a key written twice is refused even when identical (JSON.parse would keep only the last)', () => {
  assert.throws(() => P.parseConfig('{"PORT": 1, "PORT": 2}', '/d/config.json'), /PORT is given twice/);
  assert.throws(() => P.parseConfig('{"PORT": null, "port": 2}', '/d/config.json'), /PORT is given twice/);
  // Nested objects and strings that look like keys are not top-level settings.
  assert.deepEqual(P.parseConfig('{"EXTRA_MCP_SERVERS": {"a": {"url": "u"}, "b": {"url": "u"}}, "NOTE": "\\"PORT\\": 1", "PORT": 3}', '/c'),
    { EXTRA_MCP_SERVERS: '{"a":{"url":"u"},"b":{"url":"u"}}', NOTE: '"PORT": 1', PORT: '3' });
});

test('a blank KEY= in the environment does not hide the config file value', () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify({ COMPOSIO_API_KEY: 'from-file', PORT: 9001 }));
  const e: Record<string, string | undefined> = { DATA_DIR: d, COMPOSIO_API_KEY: '', PORT: '9002' };
  assert.deepEqual(P.applyConfig(e).applied, ['COMPOSIO_API_KEY']);
  assert.equal(e.COMPOSIO_API_KEY, 'from-file');
  assert.equal(e.PORT, '9002');
});

test('an empty secret file is refused, never returned as the secret', () => {
  const d = tmp();
  const p = P.loadProfile({ DATA_DIR: d });
  fs.writeFileSync(path.join(d, 'secrets', 'session_secret'), '\n');
  assert.throws(() => P.persistentSecret('session_secret', p), (e: any) => e instanceof P.ProfileError && /session_secret is empty; delete it/.test(e.message));
  fs.rmSync(path.join(d, 'secrets', 'session_secret'));
  const a = P.persistentSecret('session_secret', p);
  assert.ok(a.length >= 40);
  assert.deepEqual(fs.readdirSync(path.join(d, 'secrets')), ['session_secret'], 'no temporary file is left behind');
});

test('servers starting together on one data folder agree on one secret', async () => {
  const d = tmp();
  const at = Date.now() + 4000;
  const body = `const P = await import(src + 'profile.ts');
while (Date.now() < ${at}) { /* start together */ }
console.log('RESULT ' + JSON.stringify(P.persistentSecret('session_secret')));`;
  const file = path.join(tmp(), 'race.mts');
  fs.writeFileSync(file, `const src = ${JSON.stringify(srcUrl)};\n${body}\n`);
  const run = () => new Promise<{ status: number | null; out: string; err: string }>((resolve) => {
    const c = spawn(tsx, [file], { cwd: serverDir, env: { PATH: process.env.PATH!, DATA_DIR: d } });
    let out = '', err = '';
    c.stdout.on('data', (b) => (out += b)); c.stderr.on('data', (b) => (err += b));
    c.on('close', (status) => resolve({ status, out, err }));
  });
  const results = await Promise.all(Array.from({ length: 8 }, run));
  const secrets = results.map((r) => {
    assert.equal(r.status, 0, r.err);
    return JSON.parse(r.out.split('\n').find((l) => l.startsWith('RESULT '))!.slice(7));
  });
  assert.equal(new Set(secrets).size, 1, 'every start uses the same secret');
  assert.equal(secrets[0], fs.readFileSync(path.join(d, 'secrets', 'session_secret'), 'utf8').trim());
  assert.deepEqual(fs.readdirSync(path.join(d, 'secrets')), ['session_secret']);
});

test('DATA_DIR never signs with the .env.example placeholder; legacy keeps today\'s rule', () => {
  const d = tmp();
  const body = `const { env } = await import(src + 'env.ts'); console.log('RESULT ' + JSON.stringify(env.sessionSecret));`;
  const r = probe({ DATA_DIR: d, HOME: tmp(), SESSION_SECRET: P.EXAMPLE_SESSION_SECRET }, body);
  assert.equal(r.status, 0, r.stderr);
  assert.notEqual(r.out, P.EXAMPLE_SESSION_SECRET);
  assert.equal(r.out, fs.readFileSync(path.join(d, 'secrets', 'session_secret'), 'utf8').trim());
  assert.match(r.stderr, /SESSION_SECRET is the placeholder from \.env\.example/);
  const own = probe({ DATA_DIR: d, HOME: tmp(), SESSION_SECRET: 'my-own-secret' }, body);
  assert.equal(own.out, 'my-own-secret');
  const legacy = probe({ HOME: tmp(), XAI_API_KEY: 'x', COMPOSIO_API_KEY: 'c', COMPUTER_PROVIDER: 'local', DB_PATH: path.join(tmp(), 'g.db'), SESSION_SECRET: P.EXAMPLE_SESSION_SECRET }, body);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(legacy.out, P.EXAMPLE_SESSION_SECRET, 'without DATA_DIR nothing changes');
});

test('.env.example leaves SESSION_SECRET and COMPUTER_PROVIDER unset', () => {
  const text = fs.readFileSync(path.join(serverDir, '..', '.env.example'), 'utf8');
  assert.doesNotMatch(text, /^SESSION_SECRET=/m);
  assert.doesNotMatch(text, /^COMPUTER_PROVIDER=/m);
});

test('COMPUTER_PROVIDER: legacy as on main (any case, agent37); with DATA_DIR an unknown value refuses to start', () => {
  for (const [v, want] of [[undefined, 'orgo'], ['local', 'local'], ['orgo', 'orgo'], ['Local', 'local'], [' agent37 ', 'agent37'], ['anything', 'orgo']] as const) {
    assert.equal(P.parseComputerProvider(v, true), want, `legacy ${v}`);
  }
  for (const [v, want] of [[undefined, 'local'], ['', 'local'], ['local', 'local'], ['orgo', 'orgo'], [' Orgo ', 'orgo'], ['LOCAL', 'local'], ['Agent37', 'agent37']] as const) {
    assert.equal(P.parseComputerProvider(v, false), want, `data dir ${v}`);
  }
  assert.throws(() => P.parseComputerProvider('orgoo', false), /COMPUTER_PROVIDER must be "local", "orgo" or "agent37", not "orgoo"/);
  const r = probe({ DATA_DIR: tmp(), HOME: tmp(), COMPUTER_PROVIDER: 'lokal' }, `await import(src + 'env.ts'); console.log('RESULT {}');`);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /COMPUTER_PROVIDER must be "local", "orgo" or "agent37", not "lokal"/);
});

test('/computer/profile reports the paths in use, overrides included', () => {
  const d = tmp();
  const o = tmp();
  const over = {
    DB_PATH: path.join(o, 'db.sqlite'), ENGINES_DIR: path.join(o, 'eng'), MACRO_AUTH_HOME: path.join(o, 'macro'), HERMES_HOME_PRIMARY: path.join(o, 'hermes'),
    LOCAL_SCREENS_DIR: path.join(o, 'screens'), PROVIDER_KEYS_FILE: path.join(o, 'keys.json'), WORKSPACE_PROJECTS_DIR: path.join(o, 'projects'),
  };
  const r = probe({ DATA_DIR: d, HOME: tmp(), ...over }, `const { env } = await import(src + 'env.ts');
const { configApi } = await import(src + 'routes-config.ts');
const { api } = await import(src + 'routes.ts');
const { Hono } = await import(honoUrl);
const app = new Hono(); app.route('/api', api); app.route('/api', configApi);
${SIGN_IN}
const res = await app.request('/api/computer/profile', { headers: { cookie } });
console.log('RESULT ' + JSON.stringify({ status: res.status, body: await res.json(), env: { db: env.dbPath, engines: env.enginesDir, macroAuth: env.macroAuthHome, hermesHome: env.hermesHome, localScreens: env.localScreensDir } }));`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.out.status, 200, JSON.stringify(r.out.body));
  const paths = r.out.body.paths;
  for (const k of ['db', 'engines', 'macroAuth', 'hermesHome', 'localScreens']) assert.equal(paths[k], r.out.env[k], k);
  assert.equal(paths.providerKeys, over.PROVIDER_KEYS_FILE);
  assert.equal(paths.projects, over.WORKSPACE_PROJECTS_DIR);
  assert.equal(paths.files, path.join(d, 'files'), 'no override: the default');
  assert.equal(r.out.body.defaults.db, path.join(d, 'grokbot.db'));
  assert.deepEqual(P.effectivePaths(P.resolveProfile({}), {}), P.resolveProfile({}).paths, 'no overrides: the defaults');
});

test('ACP harness turns run under this server\'s profile, also with a remote (Orgo) computer', () => {
  const d = tmp();
  const body = `const H = await import(src + 'harness.ts'); const { env } = await import(src + 'env.ts');
console.log('RESULT ' + JSON.stringify({ root: H.LIB_ROOT, localBox: env.localBox }));`;
  const remote = probe({ DATA_DIR: d, HOME: tmp(), COMPUTER_PROVIDER: 'orgo', ORGO_API_KEY: 'k' }, body);
  assert.equal(remote.status, 0, remote.stderr);
  assert.deepEqual(remote.out, { root: path.join(d, 'files'), localBox: false });
  const home = tmp();
  const legacy = probe({ HOME: home, XAI_API_KEY: 'x', COMPOSIO_API_KEY: 'c', SESSION_SECRET: 's', ORGO_API_KEY: 'k', DB_PATH: path.join(tmp(), 'g.db') }, body);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.deepEqual(legacy.out, { root: path.join(home, 'grokbot/files'), localBox: false }, 'without DATA_DIR as on main: the home folder of this server');
  const local = probe({ HOME: tmp(), XAI_API_KEY: 'x', COMPOSIO_API_KEY: 'c', SESSION_SECRET: 's', COMPUTER_PROVIDER: 'local', DB_PATH: path.join(tmp(), 'g.db') }, body);
  assert.equal(local.status, 0, local.stderr);
  assert.deepEqual(local.out, { root: '/root/grokbot/files', localBox: true }, 'Zo today: the Library on the local box');
});

test('without COMPOSIO_API_KEY the prompt offers no Composio tools; with it the text is unchanged', async () => {
  const r = probe({ DATA_DIR: tmp(), HOME: tmp() }, `const Pr = await import(src + 'agent/prompt.ts');
console.log('RESULT ' + JSON.stringify({ off: Pr.appToolLines('Jeff'), on: Pr.appToolLines('Jeff', true) }));`);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.out.off, /COMPOSIO_|request_app_connection/);
  assert.match(r.out.off, /not set up on this server/);
  assert.equal(r.out.on, `- Connected apps (Gmail, Calendar, Slack, GitHub, Notion and many more): find the right action with COMPOSIO_SEARCH_TOOLS, then run it with COMPOSIO_MULTI_EXECUTE_TOOL. When an app is connected, prefer it over doing the same thing in the browser. If the app you need is not connected, call request_app_connection and stop; you will be told when it is connected.
- Some actions in connected apps wait for Jeff to approve them. The tool call simply takes longer and then returns. If the answer is that they declined, do not retry; find another way or say what you could not do.
`, 'the legacy prompt stays byte-identical');
});

test('without COMPOSIO_API_KEY the integration routes answer "not set up" instead of a 500', () => {
  const r = probe({ DATA_DIR: tmp(), HOME: tmp(), APP_URL: 'http://app' }, `const { api } = await import(src + 'routes.ts');
const { Hono } = await import(honoUrl);
const app = new Hono(); app.route('/api', api);
${SIGN_IN}
const apps = await app.request('/api/apps', { headers: { cookie } });
const connect = await app.request('/api/apps/gmail/connect', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
const remove = await app.request('/api/apps/gmail', { method: 'DELETE', headers: { cookie } });
const google = await app.request('/api/auth/google/start');
console.log('RESULT ' + JSON.stringify({ apps: [apps.status, await apps.json()], connect: [connect.status, await connect.json()], remove: remove.status, google: [google.status, google.headers.get('location')] }));`);
  assert.equal(r.status, 0, r.stderr);
  const off = 'Connected apps are not set up on this server: COMPOSIO_API_KEY is missing.';
  assert.deepEqual(r.out.apps, [200, { apps: [], connected: [], connectedApps: [], categories: [], total: 0, disabled: off }]);
  assert.deepEqual(r.out.connect, [503, { error: off }]);
  assert.equal(r.out.remove, 503);
  assert.deepEqual(r.out.google, [302, 'http://app/?login=unavailable']);
});

test('x_search without a key reports a failure, not "Searched X"; pinned xAI voice names its missing key', () => {
  const r = probe({ DATA_DIR: tmp(), HOME: tmp(), VOICE_PROVIDER: 'xai', OPENAI_API_KEY: 'sk-test' }, `const T = await import(src + 'agent/tools.ts');
const V = await import(src + 'voice.ts');
const x = T.TOOLS.find((t) => t.name === 'x_search');
console.log('RESULT ' + JSON.stringify({ x: await x.impl({ query: 'q' }, { userId: 'u', botId: 'b' }), voice: V.voiceUnavailableMessage() }));`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.out.x.output, 'Research on X is not set up on this server: XAI_API_KEY is missing. Tell the user it needs an xAI key.');
  assert.match(r.out.x.summary, /^Failed/);
  assert.equal(r.out.voice, 'Voice is unavailable: VOICE_PROVIDER=xai is set but XAI_API_KEY is not configured on this server.');
});

test('the local screens script never runs what a folder name holds; the default script is unchanged', () => {
  const base = tmp();
  const dir = path.join(base, '$(touch PWNED)');
  const body = `const L = await import(src + 'local.ts'); console.log('RESULT ' + JSON.stringify(L.startDisplayScript(7)));`;
  const r = probe({ DATA_DIR: tmp(), HOME: tmp(), LOCAL_SCREENS_DIR: dir }, body);
  assert.equal(r.status, 0, r.stderr);
  const echo = (r.out as string).split('\n').find((l) => l.startsWith('echo "the VNC bridge'))!;
  const run = spawnSync('bash', ['-c', echo], { cwd: base, encoding: 'utf8' });
  assert.equal(run.stdout, `the VNC bridge for :7 did not come up (see ${dir})\n`);
  assert.ok(!fs.existsSync(path.join(base, 'PWNED')), 'nothing ran');
  const legacy = probe({ HOME: tmp(), XAI_API_KEY: 'x', COMPOSIO_API_KEY: 'c', SESSION_SECRET: 's', COMPUTER_PROVIDER: 'local', DB_PATH: path.join(tmp(), 'g.db') }, body);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.ok((legacy.out as string).includes('\necho "the VNC bridge for :7 did not come up (see /root/grokbot/local-screens)"; exit 1\n'));
  assert.ok((legacy.out as string).includes('\ncd /root/grokbot/local-screens\n'));
});

test('the desk bundle carries paths.json only when the desk is not at today\'s Zo paths', () => {
  const d = tmp();
  const body = `const D = await import(src + 'desk.ts'); console.log('RESULT ' + JSON.stringify(D.deskBundle().files['paths.json'] ?? null));`;
  const data = probe({ DATA_DIR: d, HOME: tmp() }, body);
  assert.equal(data.status, 0, data.stderr);
  assert.deepEqual(JSON.parse(data.out), { root: path.join(d, 'desk'), profiles: path.join(d, 'profiles'), files: path.join(d, 'files'), logs: path.join(d, 'desk', 'logs') });
  const remote = probe({ DATA_DIR: tmp(), HOME: tmp(), COMPUTER_PROVIDER: 'orgo', ORGO_API_KEY: 'k' }, body);
  assert.equal(remote.out, null, 'a remote computer keeps the default layout');
  const legacy = probe({ HOME: tmp(), XAI_API_KEY: 'x', COMPOSIO_API_KEY: 'c', SESSION_SECRET: 's', COMPUTER_PROVIDER: 'local', DB_PATH: path.join(tmp(), 'g.db') }, body);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(legacy.out, null);
});

test('auto-deploy refuses a relative DATA_DIR (the server would resolve it from another folder)', async () => {
  // @ts-ignore: a plain script, outside the server's TypeScript project
  const D = await import('../../scripts/auto-deploy.mjs');
  assert.equal(D.deployStateDir('/repo', undefined), '/repo/data/deploy');
  assert.equal(D.deployStateDir('/repo', '/srv/bothq'), '/srv/bothq/deploy');
  assert.throws(() => D.deployStateDir('/repo', 'bothq-data'), /DATA_DIR must be an absolute path for auto-deploy, not "bothq-data"/);
});

test('moving to DATA_DIR on a local computer warns while the old Library or profiles are left behind', () => {
  const d = tmp();
  const p = P.resolveProfile({ DATA_DIR: d });
  const has = (...fs: string[]) => (f: string) => fs.includes(f);
  assert.equal(P.movedDataNotice(true, P.resolveProfile({}), () => true), null, 'legacy: never');
  assert.equal(P.movedDataNotice(false, p, () => true), null, 'remote computer: its paths did not change');
  assert.equal(P.movedDataNotice(true, p, has()), null, 'nothing to move');
  assert.equal(P.movedDataNotice(true, p, has('/root/grokbot/files', path.join(d, 'files'))), null, 'already moved');
  const m = P.movedDataNotice(true, p, has('/root/grokbot/files', '/root/grokbot/profiles'))!;
  assert.match(m, new RegExp(`${path.join(d, 'files').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is used instead of /root/grokbot/files`));
  assert.match(m, /\/root\/grokbot\/profiles/);
  assert.match(m, /Moving an existing install/);
});

// ---------------------------------------------------------------- review fixes, second pass (PR #83)

test('without hard links the secret is still created exclusively, whole, 0600, and reused', () => {
  const d = tmp();
  const p = P.loadProfile({ DATA_DIR: d });
  const noLinks = () => { throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' }); };
  const a = P.persistentSecret('session_secret', p, noLinks);
  assert.ok(a.length >= 40);
  const file = path.join(d, 'secrets', 'session_secret');
  assert.equal(fs.readFileSync(file, 'utf8'), `${a}\n`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.join(d, 'secrets')), ['session_secret'], 'no temporary file is left behind');
  assert.equal(P.persistentSecret('session_secret', p, noLinks), a);
  assert.equal(P.persistentSecret('session_secret', p), a);
  // Any other link failure is a real error.
  const d2 = tmp();
  assert.throws(() => P.persistentSecret('session_secret', P.loadProfile({ DATA_DIR: d2 }), () => { throw Object.assign(new Error('io'), { code: 'EIO' }); }), /io/);
});

test('a secret file another start is still writing is waited for, not refused', () => {
  const d = tmp();
  const p = P.loadProfile({ DATA_DIR: d });
  const file = path.join(d, 'secrets', 'session_secret');
  fs.writeFileSync(file, '');
  const writer = spawn('bash', ['-c', `sleep 0.3; printf 'written-late\\n' > '${file}'`]);
  assert.equal(P.persistentSecret('session_secret', p), 'written-late');
  writer.kill();
});

test('sign-in-link.sh signs with the secret the server uses: .env, or the generated one with DATA_DIR', async () => {
  const script = path.join(serverDir, '..', 'scripts', 'sign-in-link.sh');
  const http = await import('node:http');
  const seen: string[] = [];
  const srv = http.createServer((req, res) => { seen.push(String(req.headers.authorization)); res.end('{"url":"http://app/link"}'); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as any).port;
  const hmac = (s: string) => `Bearer ${crypto.createHmac('sha256', s).update('owner-login').digest('hex')}`;
  const run = (envFile: string, extra: Record<string, string> = {}) => new Promise<{ status: number | null; out: string; err: string }>((resolve) => {
    const c = spawn('bash', [script, 'o@example.com'], { env: { PATH: process.env.PATH!, ENV_FILE: envFile, ...extra } });
    let out = '', err = '';
    c.stdout.on('data', (b) => (out += b)); c.stderr.on('data', (b) => (err += b));
    c.on('close', (status) => resolve({ status, out, err }));
  });
  try {
    const d = tmp();
    const p = P.loadProfile({ DATA_DIR: d });
    const generated = P.persistentSecret('session_secret', p);
    const envFile = path.join(tmp(), '.env');
    const cases: [string, Record<string, string>, string][] = [
      [`PORT=${port}\nSESSION_SECRET=legacy-secret\n`, {}, 'legacy-secret'],
      [`PORT=${port}\nDATA_DIR=${d}\n`, {}, generated],
      [`PORT=${port}\nDATA_DIR=${d}\nSESSION_SECRET=${P.EXAMPLE_SESSION_SECRET}\n`, {}, generated],
      [`PORT=${port}\n`, { DATA_DIR: d }, generated],
      [`PORT=${port}\nDATA_DIR=${d}\nSESSION_SECRET=my-own\n`, {}, 'my-own'],
    ];
    for (const [text, extra, want] of cases) {
      fs.writeFileSync(envFile, text);
      seen.length = 0;
      const r = await run(envFile, extra);
      assert.equal(r.status, 0, r.err);
      assert.equal(r.out.trim(), 'http://app/link');
      assert.deepEqual(seen, [hmac(want)], text);
    }
  } finally { srv.close(); }
});

test('without COMPOSIO_API_KEY the Composio-only app tools are neither listed nor run; with it all are', () => {
  const body = `${SIGN_IN}
const T = await import(src + 'agent/tools.ts');
const { mcpApi } = await import(src + 'mcp.ts');
const { mcpToken } = await import(src + 'engine.ts');
const Pr = await import(src + 'agent/prompt.ts');
(await import(src + 'agent/subagents.ts')).initSubagents(); // the bots columns the prompt reads
const { Hono } = await import(honoUrl);
const app = new Hono(); app.route('/mcp', mcpApi);
const rpc = async (method, params) => (await app.request('/mcp/bot-own', { method: 'POST', headers: { authorization: 'Bearer ' + mcpToken('bot-own') }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();
const listed = (await rpc('tools/list', {})).result.tools.map((t) => t.name);
const call = (await rpc('tools/call', { name: 'request_app_connection', arguments: { toolkit: 'gmail', reason: 'r' } })).result;
console.log('RESULT ' + JSON.stringify({ all: T.TOOLS.map((t) => t.name), offered: T.offeredTools().map((t) => t.name), listed, call, prompt: await Pr.instructionsFor('u-own', 'bot-own') }));`;
  // OPENSKY_DIR is an empty folder, so OpenSky is not installed for this probe, whatever computer runs it.
  const r = probe({ DATA_DIR: tmp(), HOME: tmp(), OPENSKY_DIR: tmp() }, body);
  assert.equal(r.status, 0, r.stderr);
  const composioOnly = ['list_event_triggers', 'create_event_routine', 'request_app_connection'];
  for (const n of composioOnly) {
    assert.ok(r.out.all.includes(n), n);
    assert.ok(!r.out.offered.includes(n), n);
    assert.ok(!r.out.listed.includes(n), n);
  }
  assert.ok(r.out.all.includes('opensky_look'));
  assert.ok(!r.out.listed.includes('opensky_look'));
  // Without RACEWISE_ANON_KEY the RaceWise tools are not offered either.
  const racewise = ['race_card', 'race_schedule'];
  for (const n of racewise) { assert.ok(r.out.all.includes(n), n); assert.ok(!r.out.listed.includes(n), n); }
  assert.deepEqual(r.out.offered, r.out.all.filter((n: string) => !composioOnly.includes(n) && n !== 'opensky_look' && !racewise.includes(n)), 'nothing else is dropped');
  assert.ok(r.out.listed.includes('save_file'));
  assert.equal(r.out.call.isError, true);
  assert.match(r.out.call.content[0].text, /COMPOSIO_API_KEY is missing/);
  assert.doesNotMatch(r.out.prompt, /COMPOSIO_|request_app_connection|create_event_routine|list_event_triggers/);
  // With a key (and in legacy, where the key is required) every tool is offered; the RaceWise ones need their own key.
  const on = probe({ DATA_DIR: tmp(), HOME: tmp(), OPENSKY_DIR: tmp(), COMPOSIO_API_KEY: 'k', RACEWISE_ANON_KEY: 'k' }, `const T = await import(src + 'agent/tools.ts');
console.log('RESULT ' + JSON.stringify(T.TOOLS.every((t) => T.offeredTools().includes(t) === (t.name !== 'opensky_look'))));`);
  assert.equal(on.status, 0, on.stderr);
  assert.equal(on.out, true);
});

test('deskBundle hands out a copy: changing it does not reach the bundle that gets installed', () => {
  const r = probe({ DATA_DIR: tmp(), HOME: tmp() }, `const D = await import(src + 'desk.ts');
const a = D.deskBundle(); a.files['hqlib.py'] = 'tampered'; a.files['evil.sh'] = 'x';
const b = D.deskBundle();
console.log('RESULT ' + JSON.stringify({ lib: b.files['hqlib.py'] === 'tampered', evil: 'evil.sh' in b.files }));`);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.out, { lib: false, evil: false });
});

test('the placeholder warning names the real secrets folder', () => {
  const d = tmp();
  const r = probe({ DATA_DIR: d, HOME: tmp(), SESSION_SECRET: P.EXAMPLE_SESSION_SECRET }, `await import(src + 'env.ts'); console.log('RESULT {}');`);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stderr.includes(`using the generated secret in ${path.join(d, 'secrets')} instead`), r.stderr);
  assert.ok(!r.stderr.includes('$DATA_DIR'));
});
