import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { accountGhDir } from './account-github.js';
import { ownsComputer } from './computer-owner.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import type { PrSummary } from './pr-types.js';
import type { User } from './types.js';

/**
 * GET /api/github-pr?owner=&repo=&number=: the few facts a pull request card shows. It answers { pr: null } for any
 * pull request it cannot read, whatever the reason, so a private one looks the same as one that does not exist.
 *
 * It reads with the person's own GitHub sign-in when they have one, through gh, so Bot HQ still never handles the
 * token. Everyone else reads as the public would.
 */
export const githubPrApi = new Hono<AuthVars>();
githubPrApi.use('*', requireUser);

const TTL_MS = 2 * 60_000;
const MAX_CACHED = 500;
const TIMEOUT_MS = 8_000;

// GitHub's rules: letters, digits and single inner hyphens (39 at most) for an owner; word characters, dots and hyphens for a repo.
const OWNER = /^(?=.{1,39}$)[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;
const REPO = /^(?!\.{1,2}$)[\w.-]{1,100}$/;
const NUMBER = /^[1-9]\d{0,8}$/;

// ---------- reading GitHub ----------

export type GhRunner = (args: string[], env: NodeJS.ProcessEnv) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
const realGh: GhRunner = (args, env) => new Promise((resolve) => {
  execFile('gh', args, { env, timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => resolve({ ok: !err, stdout, stderr }));
});
let runGh: GhRunner = realGh;
export function setGhForTests(r: GhRunner | null) { runGh = r ?? realGh; }

/** gh's environment for this person's own GitHub sign-in, or null when they have none. */
function ghEnvFor(user: User): NodeJS.ProcessEnv | null {
  // A member works under the workspace owner's id, but the owner's GitHub is not theirs.
  if (user.actorId && user.actorId !== user.id) return null;
  if (ownsComputer(user.id)) return { ...process.env, GH_PROMPT_DISABLED: '1' };
  const dir = accountGhDir(user.id);
  // gh can also keep a token in the computer's keyring, which every account shares: only a sign-in saved in this
  // account's own folder counts.
  try { if (!/^\s*oauth_token:/m.test(fs.readFileSync(path.join(dir, 'hosts.yml'), 'utf8'))) return null; } catch { return null; }
  const env: NodeJS.ProcessEnv = { ...process.env, GH_CONFIG_DIR: dir, GH_PROMPT_DISABLED: '1' };
  // gh prefers these over its config dir, and here they would be the computer owner's.
  for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) delete env[k];
  return env;
}

/** Keeps only what the card needs; null when GitHub's answer is not a pull request. */
function summarize(p: any): PrSummary | null {
  if (!p || typeof p.title !== 'string' || typeof p.head?.ref !== 'string' || typeof p.base?.ref !== 'string') return null;
  const count = (n: unknown) => (typeof n === 'number' && n >= 0 ? n : 0);
  return {
    title: p.title.slice(0, 300),
    status: p.merged ? 'merged' : p.state === 'closed' ? 'closed' : p.draft ? 'draft' : 'open',
    author: typeof p.user?.login === 'string' ? p.user.login : null,
    head: p.head.ref.slice(0, 255),
    base: p.base.ref.slice(0, 255),
    additions: count(p.additions),
    deletions: count(p.deletions),
  };
}

/** `apiPath` is always repos/<owner>/<repo>/pulls/<number>, from checked parts. Never throws. */
async function readPr(apiPath: string, ghEnv: NodeJS.ProcessEnv | null): Promise<PrSummary | null> {
  try {
    if (ghEnv) {
      const r = await runGh(['api', '--hostname', 'github.com', '--method', 'GET', apiPath], ghEnv);
      if (r.ok) return summarize(JSON.parse(r.stdout));
      if (/HTTP 404/.test(r.stderr)) return null;
      // Otherwise (no gh, an expired sign-in) a public pull request can still be read without it.
    }
    const res = await fetch(`https://api.github.com/${apiPath}`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'bot-hq' },
      redirect: 'error', // never anywhere but api.github.com
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return res.ok ? summarize(await res.json()) : null;
  } catch { return null; }
}

// ---------- the route ----------

/** Per person, never shared: what one can read, another may not. Failures are kept too, so they are not retried at once. */
const cache = new Map<string, { at: number; pr: Promise<PrSummary | null> }>();

githubPrApi.get('/', async (c) => {
  const { owner = '', repo = '', number = '' } = c.req.query();
  if (!OWNER.test(owner) || !REPO.test(repo) || !NUMBER.test(number)) return c.json({ error: 'Not a pull request.' }, 400);
  const user = c.get('user');
  const ghEnv = ghEnvFor(user);
  // Which way it was read is part of the key, so disconnecting GitHub also drops what it could see.
  const key = [user.actorId ?? user.id, ghEnv ? 'own' : 'public', `${owner}/${repo}/${number}`.toLowerCase()].join(' ');
  let hit = cache.get(key);
  if (!hit || Date.now() - hit.at > TTL_MS) {
    hit = { at: Date.now(), pr: readPr(`repos/${owner}/${repo}/pulls/${number}`, ghEnv) };
    cache.delete(key); // so a refreshed entry counts as the newest
    cache.set(key, hit);
    if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
  }
  c.header('Cache-Control', 'no-store');
  return c.json({ pr: await hit.pr });
});
