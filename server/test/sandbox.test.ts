import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_HIDE, JAIL_PROXY_PORT, SANDBOX_UID_BASE, botHqPaths, botNet, displayJailSpec, engineJailSpec, hermesInstallCopies, hermesInstallDirs, insideReal, jailHermesBin,
  chownTree, jailCommand, jailXDir, loopbackPort, removeEscapingLinks, sandboxState, sandboxUid, xSocketDir,
  type FsLike, type InstallFs,
} from '../src/sandbox.js';

// A pretend Zo: merged /usr, Hermes under /root/.hermes, Bot HQ in the workspace.
const present = new Set([
  '/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc',
  '/root/.local/bin/hermes', '/root/.hermes/hermes-agent', '/root/.hermes/tools',
  '/home/workspace/Projects/bot-hq/data/engines/bot_a', '/root/grokbot/files/bot_a',
  '/home/workspace/Projects/bot-hq/data/github-backups/usr_x/gh',
  '/opt/node24/bin', '/root/.local/bin', '/home/workspace/Projects/bot-hq/node_modules/.bin', '/usr/local/bin',
]);
const links: Record<string, string> = { '/bin': 'usr/bin', '/sbin': 'usr/sbin', '/lib': 'usr/lib', '/lib64': 'usr/lib64' };
const zo: FsLike = { exists: (p) => present.has(p), readlink: (p) => links[p] ?? null };

const input = {
  userId: 'usr_x',
  home: '/home/workspace/Projects/bot-hq/data/engines/bot_a',
  cwd: '/root/grokbot/files/bot_a',
  accountPaths: ['/home/workspace/Projects/bot-hq/data/github-backups/usr_x/gh'],
  programs: ['/root/.local/bin/hermes', '/root/.hermes/hermes-agent', '/root/.hermes/tools'],
  pathEnv: '/root/.local/bin:/opt/node24/bin:/usr/local/bin:/usr/bin:/home/workspace/Projects/bot-hq/node_modules/.bin:relative',
  privateRoots: ['/root', '/home/workspace'],
  display: true,
};

test('an account has one unprivileged uid, the same for all its bots', () => {
  const a = sandboxUid('usr_x');
  assert.equal(a, sandboxUid('usr_x'));
  assert.ok(a >= SANDBOX_UID_BASE);
  assert.notEqual(a, sandboxUid('usr_y'));
});

test('the jail runs as that uid and never as root', () => {
  const s = engineJailSpec(input, zo);
  assert.equal(s.uid, sandboxUid('usr_x'));
  assert.equal(s.gid, s.uid);
  assert.ok(s.uid > 0);
});

test('only its own home, Library and sign-ins are writable', () => {
  const s = engineJailSpec(input, zo);
  assert.deepEqual(s.rw.sort(), [input.home, input.cwd, ...input.accountPaths].sort());
});

test('the system and the Hermes install are read-only; nothing else of /root or the workspace is visible', () => {
  const s = engineJailSpec(input, zo);
  assert.ok(s.ro.includes('/usr') && s.ro.includes('/etc'));
  for (const p of input.programs) assert.ok(s.ro.includes(p), p);
  assert.ok(s.ro.includes('/opt/node24/bin'));
  // PATH folders in private places stay out; system ones are already there through /usr.
  assert.ok(!s.ro.includes('/root/.local/bin'));
  assert.ok(!s.ro.includes('/home/workspace/Projects/bot-hq/node_modules/.bin'));
  assert.ok(!s.ro.includes('/usr/local/bin'));
  assert.ok(!s.ro.includes('relative'));
  const visible = [...s.ro, ...s.rw];
  for (const secret of ['/root', '/root/.zo_secrets', '/root/.hermes', '/root/.hermes/.env', '/home/workspace/Projects/bot-hq',
    '/home/workspace/Projects/bot-hq/.env', '/home/workspace/Projects/bot-hq/data/grokbot.db', '/opt/supabase',
    '/home/workspace/Projects/bot-hq/data/engines', '/home/workspace/Projects/bot-hq/data/engines/bot_b']) {
    assert.ok(!visible.includes(secret), secret);
  }
});

test('a merged /usr is recreated as links, and service configs in /etc are hidden', () => {
  const s = engineJailSpec(input, zo);
  assert.deepEqual(s.symlinks, links);
  assert.ok(!s.ro.includes('/bin'));
  for (const h of DEFAULT_HIDE) assert.ok(s.hide.includes(h), h);
  assert.ok(s.hide.includes('/etc/zo'));
});

test('its screen is reachable only when it has one', () => {
  assert.deepEqual(engineJailSpec(input, zo).tmpShared, ['/tmp/.X11-unix']);
  assert.deepEqual(engineJailSpec({ ...input, display: false }, zo).tmpShared, []);
});

test('the command runs the program through bot-jail.py, isolated from the bot\'s folder', () => {
  const s = engineJailSpec(input, zo);
  const { command, args } = jailCommand(s, ['/root/.local/bin/hermes', 'gateway', 'run'], 'python3', '/srv/bot-jail.py');
  assert.equal(command, 'python3');
  // -I: Python ignores the current folder (the bot's home, which it owns) when importing.
  assert.deepEqual(args.slice(0, 2), ['-I', '/srv/bot-jail.py']);
  assert.deepEqual(JSON.parse(args[2]), s);
  assert.deepEqual(args.slice(3), ['--', '/root/.local/bin/hermes', 'gateway', 'run']);
  assert.throws(() => jailCommand(s, []));
});

test('on by default where it can be, off only when asked', () => {
  assert.equal(sandboxState(undefined, 'linux', 0), 'on');
  assert.equal(sandboxState('1', 'linux', 0), 'on');
  assert.equal(sandboxState('0', 'linux', 0), 'off');
  assert.equal(sandboxState(undefined, 'linux', 1000), 'unavailable');
  assert.equal(sandboxState(undefined, 'win32', -1), 'unavailable');
});

// Real files from here on. Making symlinks may need rights Windows does not give: those tests are skipped there.
const canLink = (() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-link-'));
  try { fs.symlinkSync(d, path.join(d, 'l')); return true; } catch { return false; } finally { fs.rmSync(d, { recursive: true, force: true }); }
})();

test('links leading out of its paths are removed; its own stay', { skip: !canLink }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-'));
  const home = path.join(tmp, 'home');
  const acct = path.join(tmp, 'acct');
  const secret = path.join(tmp, 'secret.env');
  fs.mkdirSync(path.join(home, 'memories'), { recursive: true });
  fs.mkdirSync(acct);
  fs.writeFileSync(secret, 'SESSION_SECRET=x\n');
  fs.writeFileSync(path.join(home, 'SOUL.md'), 'me');
  fs.symlinkSync(secret, path.join(home, '.env'));
  fs.symlinkSync(secret, path.join(home, 'memories', 'MEMORY.md'));
  fs.symlinkSync(tmp, path.join(home, 'up'));
  fs.symlinkSync(path.join(home, 'SOUL.md'), path.join(home, 'soul-link'));
  fs.symlinkSync(acct, path.join(home, 'gh'));
  // A chain: inside at first, outside in the end.
  fs.symlinkSync(path.join(home, '.env'), path.join(home, 'chain'));

  const gone = (await removeEscapingLinks(home, [home, acct])).map((p) => path.relative(home, p));
  for (const p of ['.env', path.join('memories', 'MEMORY.md'), 'up']) assert.ok(gone.includes(p), p);
  // `chain` goes too, or is left dangling at the (now removed) .env inside the home: either way it leads nowhere outside.
  const chain = path.join(home, 'chain');
  if (fs.existsSync(chain)) assert.ok(fs.realpathSync(chain).startsWith(home));
  assert.ok(fs.lstatSync(path.join(home, 'soul-link')).isSymbolicLink());
  assert.ok(fs.lstatSync(path.join(home, 'gh')).isSymbolicLink());
  assert.equal(fs.readFileSync(secret, 'utf8'), 'SESSION_SECRET=x\n');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('a bot\'s file is read back only if it really is inside its home', { skip: !canLink }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-in-'));
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, 'memories'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'secret'), 'x');
  fs.writeFileSync(path.join(home, 'memories', 'USER.md'), 'ok');
  fs.symlinkSync(path.join(tmp, 'secret'), path.join(home, 'memories', 'MEMORY.md'));
  assert.equal(insideReal(home, path.join(home, 'memories', 'USER.md')), true);
  assert.equal(insideReal(home, path.join(home, 'memories', 'MEMORY.md')), false);
  assert.equal(insideReal(home, path.join(home, 'memories', 'none.md')), false);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('root-only install metadata is copied in only from read-only paths that exist', () => {
  present.add('/root/.hermes/hermes-agent/install-stamp.json');
  const copies = [...hermesInstallCopies('/root/.hermes'), '/root/.hermes/.env', '/home/workspace/Projects/bot-hq/.env'];
  const s = engineJailSpec({ ...input, copies }, zo);
  // .hermes-bootstrap-complete is not in the pretend Zo; the two .env files are outside every read-only path.
  assert.deepEqual(s.copies, ['/root/.hermes/hermes-agent/install-stamp.json']);
});

// A pretend disk for hermesInstallDirs: links, file text and which paths exist.
function installFs(links: Record<string, string>, files: Record<string, string>, dirs: string[] = []): InstallFs {
  const real = (p: string): string | null => {
    for (const [from, to] of Object.entries(links)) if (p === from || p.startsWith(`${from}/`)) return real(to + p.slice(from.length));
    return p in files || dirs.includes(p) ? p : null;
  };
  return { realpath: real, head: (p) => files[real(p) ?? p] ?? null, exists: (p) => real(p) !== null };
}

test('the installer\'s layout: a launcher into a checkout\'s virtualenv on a uv Python, all shown read-only', () => {
  const uv = '/root/.local/share/uv/python';
  const fsx = installFs(
    { [`${uv}/cpython-3.14-linux-x86_64-gnu`]: `${uv}/cpython-3.14.10-linux-x86_64-gnu` },
    {
      '/root/.local/bin/hermes': '#!/bin/sh\nexec /root/.hermes/hermes-agent/.hermes/bin/hermes "$@"\n',
      '/root/.hermes/hermes-agent/.hermes/bin/hermes': '#!/root/.hermes/hermes-agent/.hermes/bin/python\nimport sys\n',
      '/root/.hermes/hermes-agent/.hermes/pyvenv.cfg': `home = ${uv}/cpython-3.14-linux-x86_64-gnu/bin\nversion_info = 3.14\n`,
      '/root/.hermes/hermes-agent/pyproject.toml': '[project]\n',
    },
    [`${uv}/cpython-3.14.10-linux-x86_64-gnu`],
  );
  // uv's folder for the Python is a link to its sibling; the sandbox would bind it as that sibling, so both are shown
  // through the folder holding them.
  assert.deepEqual(hermesInstallDirs('/root/.local/bin/hermes', fsx), ['/root/.hermes/hermes-agent', uv]);
});

test('a HERMES_BIN that is a link is started by the file it leads to, the path the jail shows', () => {
  const fsx = installFs({ '/root/.local/bin/hermes': '/root/.hermes/hermes-agent/hermes' }, { '/root/.hermes/hermes-agent/hermes': '#!/usr/bin/env python3\n' });
  assert.equal(jailHermesBin('/root/.local/bin/hermes', fsx), '/root/.hermes/hermes-agent/hermes');
  assert.equal(jailHermesBin('/opt/hermes/bin/hermes', installFs({}, { '/opt/hermes/bin/hermes': '' })), '/opt/hermes/bin/hermes');
  assert.equal(jailHermesBin('/missing/hermes', installFs({}, {})), '/missing/hermes', 'nothing to resolve: as given');
  assert.equal(jailHermesBin('hermes', fsx), 'hermes', 'a bare name is found on PATH');
});

test('a Python folder that is no link is shown itself', () => {
  const fsx = installFs({}, {
    '/root/.hermes/hermes-agent/venv/bin/hermes': '#!/root/.hermes/hermes-agent/venv/bin/python\n',
    '/root/.hermes/hermes-agent/venv/pyvenv.cfg': 'home = /opt/py312/bin\n',
    '/root/.hermes/hermes-agent/setup.py': '',
  }, ['/opt/py312']);
  assert.deepEqual(hermesInstallDirs('/root/.hermes/hermes-agent/venv/bin/hermes', fsx), ['/root/.hermes/hermes-agent', '/opt/py312']);
});

test('a virtualenv on the system Python adds only the virtualenv; nothing for a bare name or a missing program', () => {
  const fsx = installFs({}, {
    '/opt/hermes/venv/bin/hermes': '#!/opt/hermes/venv/bin/python\n',
    '/opt/hermes/venv/pyvenv.cfg': 'home = /usr/bin\n',
    '/usr/local/bin/hermes': '\x7fELF',
  });
  assert.deepEqual(hermesInstallDirs('/opt/hermes/venv/bin/hermes', fsx), ['/opt/hermes/venv'], '/usr is shown already');
  assert.deepEqual(hermesInstallDirs('/usr/local/bin/hermes', fsx), [], 'a program in a system folder needs nothing more');
  assert.deepEqual(hermesInstallDirs('hermes', fsx), []);
  assert.deepEqual(hermesInstallDirs('/nowhere/hermes', fsx), []);
});

test('install metadata is copied from the real install too', () => {
  assert.deepEqual(hermesInstallCopies('/srv/bothq/hermes', ['/root/.hermes/hermes-agent']), [
    '/srv/bothq/hermes/hermes-agent/install-stamp.json', '/srv/bothq/hermes/hermes-agent/.hermes-bootstrap-complete',
    '/root/.hermes/hermes-agent/install-stamp.json', '/root/.hermes/hermes-agent/.hermes-bootstrap-complete',
  ]);
});

test('its network reaches only its own paths of Bot HQ, its own Chrome and the proxy', () => {
  const net = botNet({ hqUrl: 'http://127.0.0.1:8797', hqPaths: botHqPaths('bot_a'), cdpPort: 9304, publish: [18001] });
  assert.deepEqual(net.out, [
    { port: 8797, to: '127.0.0.1:8797', paths: ['/mcp/bot_a', '/api/free-llm/bot_a/'] },
    { port: 9304, to: '127.0.0.1:9304' },
  ]);
  assert.deepEqual(net.in, [18001]);
  assert.equal(net.proxy, JAIL_PROXY_PORT);
  // Nothing else of the computer's: no Postgres, no 9router, no other screen.
  for (const port of [5432, 8790, 9305, 54321]) assert.ok(!net.out.some((o) => o.port === port), String(port));
});

test('a Bot HQ under a path keeps its prefix; one elsewhere is reached through the proxy', () => {
  assert.deepEqual(botNet({ hqUrl: 'http://localhost:8787/hq/', hqPaths: botHqPaths('bot_a') }).out[0].paths, ['/hq/mcp/bot_a', '/hq/api/free-llm/bot_a/']);
  assert.deepEqual(botNet({ hqUrl: 'https://hq.example.com', hqPaths: botHqPaths('bot_a') }).out, []);
  assert.deepEqual(botNet({ hqUrl: 'http://10.0.0.5:8797', hqPaths: botHqPaths('bot_a') }).out, []);
});

test('only Chrome on this computer is forwarded', () => {
  assert.equal(loopbackPort('http://127.0.0.1:9304'), 9304);
  assert.equal(loopbackPort('http://localhost:9222/'), 9222);
  assert.equal(loopbackPort('http://10.1.2.3:9222'), null);
  assert.equal(loopbackPort('ws://127.0.0.1:9222'), null);
  assert.equal(loopbackPort(''), null);
});

test('a sandboxed screen shows only its own X socket folder, read-only', () => {
  const s = engineJailSpec({ ...input, xDir: '/run/bot-x/104' }, zo);
  assert.deepEqual(s.tmpShared, []);
  assert.deepEqual(s.tmpBinds, { '/tmp/.X11-unix': '/run/bot-x/104' });
  assert.equal(s.tmpBindsRw, undefined);
  assert.equal(s.user, 'bot');
});

test("the X server's jail: the account's uid, no files of the computer's, no network, its socket folder writable", () => {
  const d = displayJailSpec('usr_x', 104, [], zo);
  assert.equal(d.uid, sandboxUid('usr_x'));
  assert.deepEqual(d.rw, []);
  assert.deepEqual(d.tmpBindsRw, { '/tmp/.X11-unix': xSocketDir(104) });
  assert.deepEqual(d.net, { out: [], in: [] });
  assert.ok(!d.ro.some((p) => p.startsWith('/root') || p.startsWith('/home')));
});

test('a display is sandboxed only when its socket folder exists and is no link', () => {
  const fsx: FsLike = { exists: (p) => p === '/run/bot-x/104' || p === '/run/bot-x/105', readlink: (p) => (p === '/run/bot-x/105' ? '/root' : null) };
  assert.equal(jailXDir(':104', fsx), '/run/bot-x/104');
  assert.equal(jailXDir(':105', fsx), null);
  assert.equal(jailXDir(':106', fsx), null);
  assert.equal(jailXDir('nonsense', fsx), null);
});

test('Hermes\' Python environment is not walked for links; the rest of the home is', { skip: !canLink }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-skip-'));
  try {
    const home = path.join(tmp, 'home');
    fs.mkdirSync(path.join(home, 'installs', 'x'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'outside'), 'x');
    fs.symlinkSync(path.join(tmp, 'outside'), path.join(home, 'installs', 'x', 'py'));
    fs.symlinkSync(path.join(tmp, 'outside'), path.join(home, '.env'));
    const gone = (await removeEscapingLinks(home, [home], [path.join(home, 'installs')])).map((p) => path.relative(home, p));
    assert.deepEqual(gone, ['.env']);
    assert.ok(fs.lstatSync(path.join(home, 'installs', 'x', 'py')).isSymbolicLink());
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('many files are walked without stalling the event loop', { skip: !canLink }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-many-'));
  try {
    for (let d = 0; d < 40; d++) {
      fs.mkdirSync(path.join(tmp, `d${d}`));
      for (let f = 0; f < 50; f++) fs.writeFileSync(path.join(tmp, `d${d}`, `f${f}`), '');
    }
    let ticks = 0;
    const t = setInterval(() => { ticks++; }, 1);
    const gone = await removeEscapingLinks(tmp, [tmp]);
    clearInterval(t);
    assert.deepEqual(gone, []);
    // Timers ran while the walk was going on: it yielded rather than blocking.
    assert.ok(ticks > 0);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// Only root can give files away, so this runs on the server (as root), not on a developer's laptop.
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
test('a half-done handover is finished: root files deep in an already-owned Python environment are given over too', { skip: !isRoot }, async () => {
  const uid = SANDBOX_UID_BASE + 4242;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chown-test-'));
  const lock = path.join(home, 'installs', 'abc', 'pm-runtime', '.prepare.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, '');
  fs.symlinkSync('/root/.zo_secrets', path.join(home, 'installs', 'abc', 'link'));
  // A start cut off partway: the top folders were given over, what is inside them was not.
  for (const d of [home, path.join(home, 'installs'), path.join(home, 'installs', 'abc')]) fs.chownSync(d, uid, uid);
  await chownTree(home, uid, uid);
  for (const p of [path.dirname(lock), lock]) assert.equal(fs.statSync(p).uid, uid, p);
  assert.equal(fs.lstatSync(path.join(home, 'installs', 'abc', 'link')).uid, uid, 'the link itself is re-owned');
  assert.equal(fs.statSync('/root').uid, 0, 'never followed out of the tree');
  // A folder swapped for a link to somewhere else: what is behind the link stays root's.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'chown-outside-'));
  fs.writeFileSync(path.join(outside, 'secret'), '');
  fs.symlinkSync(outside, path.join(home, 'installs', 'swapped'));
  await chownTree(home, uid, uid);
  assert.equal(fs.statSync(path.join(outside, 'secret')).uid, 0, 'not gone into through a link');
  assert.equal(fs.statSync(outside).uid, 0);
  fs.rmSync(outside, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});
