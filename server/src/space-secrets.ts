import crypto from 'node:crypto';
import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import { env } from './env.js';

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
 *   from its own workspace.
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

export type SpaceSecret = { id: string; spaceId: string; name: string; note: string; createdAt: number; updatedAt: number };

const toSecret = (r: any): SpaceSecret => ({ id: r.id, spaceId: r.space_id, name: r.name, note: r.note, createdAt: r.created_at, updatedAt: r.updated_at });

/** Secret names (never values) in a workspace. */
export function listSpaceSecrets(userId: string, spaceId: string): SpaceSecret[] {
  ownSpace(userId, spaceId);
  return (db.prepare('SELECT * FROM space_secrets WHERE space_id=? ORDER BY name').all(spaceId) as any[]).map(toSecret);
}

export function setSpaceSecret(userId: string, spaceId: string, input: { name?: unknown; value?: unknown; note?: unknown }): SpaceSecret {
  ownSpace(userId, spaceId);
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const value = typeof input.value === 'string' ? input.value : '';
  if (!/^[A-Za-z][A-Za-z0-9_.-]{1,79}$/.test(name)) throw new BoundaryError('Name it like a variable: letters, digits, dot, dash or underscore.', 400);
  if (!value) throw new BoundaryError('A secret needs a value.', 400);
  if (value.length > 8_000) throw new BoundaryError('That value is too long for a secret.', 400);
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 300) : '';
  const { cipher, iv, tag } = encrypt(value);
  const existing = db.prepare('SELECT id FROM space_secrets WHERE space_id=? AND name=?').get(spaceId, name) as any;
  if (existing) {
    db.prepare('UPDATE space_secrets SET cipher=?, iv=?, tag=?, note=?, updated_at=? WHERE id=?').run(cipher, iv, tag, note, now(), existing.id);
    return toSecret(db.prepare('SELECT * FROM space_secrets WHERE id=?').get(existing.id));
  }
  const id = newId('sec');
  const t = now();
  db.prepare('INSERT INTO space_secrets(id,space_id,name,note,cipher,iv,tag,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, spaceId, name, note, cipher, iv, tag, t, t);
  return toSecret(db.prepare('SELECT * FROM space_secrets WHERE id=?').get(id));
}

export function deleteSpaceSecret(userId: string, spaceId: string, secretId: string): boolean {
  ownSpace(userId, spaceId);
  return db.prepare('DELETE FROM space_secrets WHERE id=? AND space_id=?').run(secretId, spaceId).changes > 0;
}

/**
 * Read one secret's value for a bot. Only the bot's own workspace is consulted: a bot in "Client A" cannot read a
 * "Client B" secret even by guessing its name. The tool that calls this is an approval-gated one.
 */
export function readSecretForBot(botId: string, name: unknown): { value: string; space: string } {
  const bot = db.prepare('SELECT b.space_id, s.name FROM bots b LEFT JOIN spaces s ON s.id=b.space_id WHERE b.id=?').get(botId) as any;
  if (!bot?.space_id) throw new BoundaryError('You are not in a workspace, so there are no workspace secrets to read.');
  const n = typeof name === 'string' ? name.trim() : '';
  const r = db.prepare('SELECT * FROM space_secrets WHERE space_id=? AND name=?').get(bot.space_id, n) as any;
  if (!r) throw new BoundaryError(`No secret named “${n}” in the ${bot.name} workspace.`);
  return { value: decrypt(r.cipher, r.iv, r.tag), space: bot.name };
}

/** The secret names a bot may ask for, by name, so it knows what exists without seeing values. */
export function secretNamesForBot(botId: string): string[] {
  const bot = db.prepare('SELECT space_id FROM bots WHERE id=?').get(botId) as any;
  if (!bot?.space_id) return [];
  return (db.prepare('SELECT name FROM space_secrets WHERE space_id=? ORDER BY name').all(bot.space_id) as any[]).map((r) => r.name);
}
