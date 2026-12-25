import crypto from 'node:crypto';
import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import { env } from './env.js';
import { MAX_ENV_ENTRIES, MAX_ENV_TEXT, parseDotenv, SECRET_NAME, type EnvSkip } from './lib/dotenv.js';

/**
 * Company boundaries per workspace (the "Scoped secrets & company boundaries" half of the org pillar).
 *
 * Two things are kept apart by workspace:
 *
 * - **Apps.** A workspace with no apps listed may use every connected app (the old behaviour). List one app and
 *   the workspace is closed: bots in it may use only the apps on its list. So a "Client A" workspace holding the
 *   Gmail connection cannot be used by the bot working in "Client B".
 * - **Secrets.** Values a bot needs (an API key, a login note, an account id) live with the workspace, not in the
 *   bot's instructions. A bot reads one by name with the space_secret tool, which asks the person first, and only
 *   from its own workspace. Bots with no workspace read the account's general secrets instead, which no bot inside a
 *   workspace can see.
 *
 * Values are encrypted at rest with AES-256-GCM under a key derived from SESSION_SECRET; nothing here ever
 * returns a value except readSecret, and the API only ever returns names.
 */

const key = () => crypto.createHash('sha256').update(`${env.sessionSecret}:space-secrets`).digest();

function encrypt(plain: string): { cipher: string; iv: string; tag: string } {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return { cipher: enc.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64') };
}

function decrypt(cipher: string, iv: string, tag: string): string {
  const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(cipher, 'base64')), d.final()]).toString('utf8');
}

db.exec(`CREATE TABLE IF NOT EXISTS space_apps (
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  app_slug TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (space_id, app_slug)
);
CREATE TABLE IF NOT EXISTS space_secrets (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  cipher TEXT NOT NULL,
  iv TEXT NOT NULL,
  tag TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (space_id, name)
);
CREATE TABLE IF NOT EXISTS account_secrets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  cipher TEXT NOT NULL,
  iv TEXT NOT NULL,
  tag TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (user_id, name)
);`);

export class BoundaryError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 409) { super(message); }
}

const ownSpace = (userId: string, spaceId: string) => {
  const s = db.prepare('SELECT id, name FROM spaces WHERE id=? AND user_id=?').get(spaceId, userId) as any;
  if (!s) throw new BoundaryError('Workspace not found.', 404);
  return s;
};

/** The apps a workspace allows; an empty list means it has not been restricted. */
export function listSpaceApps(userId: string, spaceId: string): string[] {
  ownSpace(userId, spaceId);
  return (db.prepare('SELECT app_slug FROM space_apps WHERE space_id=? ORDER BY app_slug').all(spaceId) as any[]).map((r) => r.app_slug);
}

export function setSpaceApp(userId: string, spaceId: string, slug: unknown, on: boolean): string[] {
  ownSpace(userId, spaceId);
  const app = typeof slug === 'string' ? slug.trim().toLowerCase() : '';
  if (!/^[a-z0-9][a-z0-9_-]{1,40}$/.test(app)) throw new BoundaryError('Unknown app.', 400);
  if (on) db.prepare('INSERT OR IGNORE INTO space_apps(space_id,app_slug,created_at) VALUES (?,?,?)').run(spaceId, app, now());
  else db.prepare('DELETE FROM space_apps WHERE space_id=? AND app_slug=?').run(spaceId, app);
  return listSpaceApps(userId, spaceId);
}

/**
 * May a bot in this workspace use this app? Bots with no workspace are unrestricted; an unrestricted workspace
 * (no apps listed) allows everything. Throws with a message the bot can pass on when the answer is no.
 */
export function assertAppAllowed(botId: string, slug: string) {
  const bot = db.prepare('SELECT space_id FROM bots WHERE id=?').get(botId) as any;
  const spaceId = bot?.space_id as string | null | undefined;
  if (!spaceId) return;
  const allowed = (db.prepare('SELECT app_slug FROM space_apps WHERE space_id=?').all(spaceId) as any[]).map((r) => r.app_slug);
  if (!allowed.length) return;
  if (allowed.includes(slug.toLowerCase())) return;
  const space = db.prepare('SELECT name FROM spaces WHERE id=?').get(spaceId) as any;
  throw new BoundaryError(`The ${space?.name ?? 'this'} workspace does not allow the ${slug} app. Ask the person to add it to the workspace in Settings → Permissions.`);
}

/** `spaceId` is null for a general secret (bots with no workspace). */
export type SpaceSecret = { id: string; spaceId: string | null; name: string; note: string; createdAt: number; updatedAt: number };

const toSecret = (r: any): SpaceSecret => ({ id: r.id, spaceId: r.space_id ?? null, name: r.name, note: r.note, createdAt: r.created_at, updatedAt: r.updated_at });

/** Where a set of secrets lives: one workspace, or (null) the account's general set. */
const placeOf = (userId: string, spaceId: string | null) => {
  if (spaceId === null) return { table: 'account_secrets', col: 'user_id', owner: userId } as const;
  ownSpace(userId, spaceId);
  return { table: 'space_secrets', col: 'space_id', owner: spaceId } as const;
};

/** Secret names (never values) in a workspace, or the general ones. */
export function listSpaceSecrets(userId: string, spaceId: string | null): SpaceSecret[] {
  const p = placeOf(userId, spaceId);
  return (db.prepare(`SELECT * FROM ${p.table} WHERE ${p.col}=? ORDER BY name`).all(p.owner) as any[]).map(toSecret);
}

/** Save a secret. Saving a name again replaces its value, and keeps its note unless one is given ('' clears it). */
export function setSpaceSecret(userId: string, spaceId: string | null, input: { name?: unknown; value?: unknown; note?: unknown }): SpaceSecret {
  const p = placeOf(userId, spaceId);
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const value = typeof input.value === 'string' ? input.value : '';
  if (!SECRET_NAME.test(name)) throw new BoundaryError('Name it like a variable: letters, digits, dot, dash or underscore.', 400);
  if (!value) throw new BoundaryError('A secret needs a value.', 400);
  if (value.length > 8_000) throw new BoundaryError('That value is too long for a secret.', 400);
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 300) : null;
  const { cipher, iv, tag } = encrypt(value);
  const t = now();
  db.prepare(`INSERT INTO ${p.table}(id,${p.col},name,note,cipher,iv,tag,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(${p.col},name) DO UPDATE SET cipher=excluded.cipher, iv=excluded.iv, tag=excluded.tag, updated_at=excluded.updated_at, note=coalesce(?,note)`)
    .run(newId('sec'), p.owner, name, note ?? '', cipher, iv, tag, t, t, note);
  return toSecret(db.prepare(`SELECT * FROM ${p.table} WHERE ${p.col}=? AND name=?`).get(p.owner, name));
}

/** Save every NAME=value line of pasted or dropped .env text, all or none. Says which lines were left out, and why. */
export function importSecrets(userId: string, spaceId: string | null, text: unknown): { saved: SpaceSecret[]; skipped: EnvSkip[] } {
  placeOf(userId, spaceId);
  if (typeof text !== 'string' || !text.trim()) throw new BoundaryError('There is nothing to import.', 400);
  if (text.length > MAX_ENV_TEXT) throw new BoundaryError('That file is too large for a list of keys.', 400);
  const { entries, skipped } = parseDotenv(text);
  if (!entries.length) throw new BoundaryError('No NAME=value lines with a value were found.', 400);
  if (entries.length > MAX_ENV_ENTRIES) throw new BoundaryError(`That is more than ${MAX_ENV_ENTRIES} keys at once.`, 400);
  const saved = db.transaction(() => entries.map((e) => {
    try { return setSpaceSecret(userId, spaceId, e); } catch (err) {
      throw err instanceof BoundaryError ? new BoundaryError(`${e.name}: ${err.message} Nothing was saved.`, err.status) : err;
    }
  }))();
  return { saved, skipped };
}

export function deleteSpaceSecret(userId: string, spaceId: string | null, secretId: string): boolean {
  const p = placeOf(userId, spaceId);
  return db.prepare(`DELETE FROM ${p.table} WHERE id=? AND ${p.col}=?`).run(secretId, p.owner).changes > 0;
}

/** The one set a bot may read: its workspace's, or the general one when it has no workspace. Never both. */
const placeForBot = (botId: string) => {
  const bot = db.prepare('SELECT b.user_id, b.space_id, s.name FROM bots b LEFT JOIN spaces s ON s.id=b.space_id WHERE b.id=?').get(botId) as any;
  if (!bot) throw new BoundaryError('Bot not found.', 404);
  return bot.space_id
    ? { table: 'space_secrets', col: 'space_id', owner: bot.space_id as string, label: String(bot.name) } as const
    : { table: 'account_secrets', col: 'user_id', owner: bot.user_id as string, label: 'General' } as const;
};

/**
 * Read one secret's value for a bot. Only the bot's own set is consulted: a bot in "Client A" cannot read a
 * "Client B" or general secret even by guessing its name. The tool that calls this is an approval-gated one.
 */
export function readSecretForBot(botId: string, name: unknown): { value: string; space: string } {
  const p = placeForBot(botId);
  const n = typeof name === 'string' ? name.trim() : '';
  const r = db.prepare(`SELECT * FROM ${p.table} WHERE ${p.col}=? AND name=?`).get(p.owner, n) as any;
  if (!r) throw new BoundaryError(`No secret named “${n}” in ${p.label === 'General' ? 'the general secrets' : `the ${p.label} workspace`}.`);
  return { value: decrypt(r.cipher, r.iv, r.tag), space: p.label };
}

/** The secret names a bot may ask for, by name, so it knows what exists without seeing values. */
export function secretNamesForBot(botId: string): string[] {
  const p = placeForBot(botId);
  return (db.prepare(`SELECT name FROM ${p.table} WHERE ${p.col}=? ORDER BY name`).all(p.owner) as any[]).map((r) => r.name);
}
