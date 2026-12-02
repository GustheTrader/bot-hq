import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'profile-'));

/** Run a TypeScript snippet in a fresh process with exactly `env` (plus PATH): `src` is the server's src/ URL. */
function probe(env: Record<string, string>, body: string) {
  const dir = tmp();
  const file = path.join(dir, 'probe.mts');
  fs.writeFileSync(file, `const src = ${JSON.stringify(srcUrl)};\n${body}\n`);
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
    skillsZo: 'workspace/Skills', skillsAnthropic: 'workspace/Skills-anthropic/skills',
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
  assert.deepEqual(P.boxPaths(true, data), { files: path.join(d, 'files'), profiles: path.join(d, 'profiles'), desk: path.join(d, 'desk'), deskLogs: path.join(d, 'desk', 'logs') });
});

test('shell paths are left alone unless they need quoting', () => {
  assert.equal(P.shellPath('/root/grokbot/files/bot_1'), '/root/grokbot/files/bot_1');
  assert.equal(P.shellPath("/data/my bots/it's"), `'/data/my bots/it'\\''s'`);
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
