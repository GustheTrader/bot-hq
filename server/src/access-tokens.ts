import crypto from 'node:crypto';
import { db, now } from './db.js';
import { newId, sha256 } from './lib/ids.js';
import { roleOf } from './access.js';
import type { User } from './types.js';

/**
 * Access tokens: how a script or another app reaches Bot HQ's API as a person, without their sign-in.
 *
 * A token works for whoever made it, in the workspace they work in, checked on every request: remove a member and
 * their tokens stop reaching that workspace. Only a hash is kept, so a token is shown once, when it is made.
 *
 * What a token may call is the short list below and nothing else, so a new route is closed to tokens until someone
 * adds it here. Left out on purpose: answering approval cards (a token must never stand in for the person), moving
 * board cards (the review gate), secrets, tokens, model sign-ins, files, settings, members and the computer.
 */
export type TokenScope = 'read' | 'message';
export interface AccessToken { id: string; name: string; prefix: string; scope: TokenScope; createdAt: number; lastUsedAt: number | null; expiresAt: number | null }

export const TOKEN_PREFIX = 'bothq_sk_';
export const MAX_TOKENS = 20;
const DAY = 24 * 3600 * 1000;

const ID = '[A-Za-z0-9_-]+';
const READ = [`/api/bots`, `/api/bots/${ID}/rows`, `/api/bots/${ID}/tasks`, `/api/bots/${ID}/routines`, `/api/tasks`, `/api/routines`, `/api/board`, `/api/rooms`].map((p) => new RegExp(`^${p}$`));
const MESSAGE = [`/api/bots/${ID}/messages`, `/api/bots/${ID}/interrupt`].map((p) => new RegExp(`^${p}$`));

db.exec(`CREATE TABLE IF NOT EXISTS access_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  scope TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS access_tokens_user ON access_tokens(user_id);`);

export class TokenError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 409 = 400) { super(message); }
}

const toToken = (r: any): AccessToken => ({ id: r.id, name: r.name, prefix: r.prefix, scope: r.scope, createdAt: r.created_at, lastUsedAt: r.last_used_at, expiresAt: r.expires_at });

/** The tokens a person made themselves (`actorId`, not the workspace: a member never sees the owner's). */
export const listAccessTokens = (actorId: string): AccessToken[] =>
  (db.prepare('SELECT * FROM access_tokens WHERE user_id=? ORDER BY created_at DESC, id').all(actorId) as any[]).map(toToken);

/** Make a token. `secret` is the only time its value exists outside the caller's hands. */
export function createAccessToken(actorId: string, input: { name?: unknown; scope?: unknown; expiresInDays?: unknown }): { token: AccessToken; secret: string } {
  const name = typeof input.name === 'string' ? input.name.trim().slice(0, 60) : '';
  if (!name) throw new TokenError('Give the token a name, so you know later what uses it.');
  if (input.scope !== 'read' && input.scope !== 'message') throw new TokenError('Choose what the token may do: read, or read and message.');
  const days = input.expiresInDays;
  if (days !== null && !(typeof days === 'number' && Number.isInteger(days) && days >= 1 && days <= 3650)) throw new TokenError('Choose when the token expires.');
  const count = (db.prepare('SELECT count(*) n FROM access_tokens WHERE user_id=?').get(actorId) as { n: number }).n;
  if (count >= MAX_TOKENS) throw new TokenError(`You already have ${MAX_TOKENS} tokens. Delete one you no longer use first.`, 409);
  const secret = TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
  const id = newId('tok');
  const t = now();
  db.prepare('INSERT INTO access_tokens(id,user_id,name,hash,prefix,scope,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, actorId, name, sha256(secret), secret.slice(0, TOKEN_PREFIX.length + 6), input.scope, t, days === null ? null : t + days * DAY);
  return { token: toToken(db.prepare('SELECT * FROM access_tokens WHERE id=?').get(id)), secret };
}

export const deleteAccessToken = (actorId: string, id: string): boolean =>
  db.prepare('DELETE FROM access_tokens WHERE id=? AND user_id=?').run(id, actorId).changes > 0;

/** The access token an Authorization header carries, or null when it carries none of ours. */
export function tokenFromHeader(header: string | undefined): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(header?.trim() ?? '');
  return m && m[1].startsWith(TOKEN_PREFIX) ? m[1] : null;
}

export type TokenVerdict = { user: User } | { error: string; status: 401 | 403 };

/** Who a token speaks for on this request, or why it may not make it. */
export function checkAccessToken(secret: string, method: string, path: string): TokenVerdict {
  const r = db.prepare(`SELECT t.id AS token_id, t.scope, t.last_used_at, t.expires_at, u.*, m.workspace_id, o.name AS owner_name
    FROM access_tokens t JOIN users u ON u.id=t.user_id
    LEFT JOIN workspace_members m ON m.user_id=u.id LEFT JOIN users o ON o.id=m.workspace_id WHERE t.hash=?`).get(sha256(secret)) as any;
  if (!r) return { error: 'This access token is not valid. It may have been deleted.', status: 401 };
  if (r.expires_at !== null && r.expires_at <= now()) return { error: 'This access token has expired.', status: 401 };
  const reading = (method === 'GET' || method === 'HEAD') && READ.some((p) => p.test(path));
  const messaging = method === 'POST' && MESSAGE.some((p) => p.test(path));
  if (!reading && !messaging) return { error: 'Access tokens cannot do this. Sign in to Bot HQ instead.', status: 403 };
  const workspace = r.workspace_id ?? r.id;
  if (messaging && r.scope !== 'message') return { error: 'This access token can only read.', status: 403 };
  if (messaging && roleOf(workspace, r.id) === 'viewer') return { error: 'A read-only member cannot message Bots.', status: 403 };
  // Once a minute is enough to see whether a token is in use, and spares a write on every request.
  if (!r.last_used_at || now() - r.last_used_at > 60_000) db.prepare('UPDATE access_tokens SET last_used_at=? WHERE id=?').run(now(), r.token_id);
  return { user: { id: workspace, email: r.email, name: r.name, avatarUrl: r.avatar_url, actorId: r.id, workspaceOwner: r.workspace_id ? r.owner_name : null } };
}
