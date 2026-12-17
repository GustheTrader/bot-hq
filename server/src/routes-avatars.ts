import { Hono, type Context } from 'hono';
import { db, now } from './db.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { badJson } from './lib/http-errors.js';
import { newId } from './lib/ids.js';
import { optionalJsonBody } from './lib/json-body.js';
import { isPortraitPreset } from './portraits.js';
import type { Persona } from './types.js';

/**
 * Settings → Avatars and Settings → Personas.
 *
 * /api/avatars          the workspace's own avatars (made from a prompt or an uploaded photo), shown in every
 *                       portrait picker under "My avatars"
 * /api/avatars/generate draws an avatar from a prompt with Cloudflare Workers AI (FLUX.1 schnell, an open model);
 *                       off until CLOUDFLARE_AI_ACCOUNT_ID and CLOUDFLARE_AI_TOKEN are set
 * /api/personas         saved looks, personalities and voices that can be applied to any bot
 *
 * Applying a persona is the web app sending its fields to PATCH /api/bots/:id, so a bot changes in one place only.
 * Everything here belongs to the workspace (user.id), like the bots.
 */

db.exec(`
CREATE TABLE IF NOT EXISTS avatars (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  image TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS avatars_user ON avatars(user_id, created_at);
CREATE TABLE IF NOT EXISTS personas (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  avatar_image TEXT,
  voice TEXT,
  voice_speed REAL,
  voice_language TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS personas_user ON personas(user_id, name);
`);

/** The same rule PATCH /api/bots/:id applies to avatarImage: a JPEG data URL (the browser makes it 384×384), at most 180 kB. */
export const isAvatarImage = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= 180_000 && /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(v);

const MAX_AVATARS = 60;
const MAX_PERSONAS = 60;

const personaOf = (r: any): Persona => ({
  id: r.id, name: r.name, label: r.label, description: r.description, instructions: r.instructions,
  avatarImage: r.avatar_image ?? null, voice: r.voice ?? null, voiceSpeed: r.voice_speed ?? null, voiceLanguage: r.voice_language ?? null,
  createdAt: r.created_at, updatedAt: r.updated_at,
});

class InputError extends Error {}

const text = (v: unknown, field: string, max: number, required = false): string => {
  if (v === undefined || v === null) { if (required) throw new InputError(`Give the persona a ${field}.`); return ''; }
  if (typeof v !== 'string') throw new InputError(`The ${field} must be text.`);
  const s = v.trim();
  if (required && !s) throw new InputError(`Give the persona a ${field}.`);
  if (s.length > max) throw new InputError(`The ${field} can be at most ${max} characters.`);
  return s;
};

/** The persona fields in a request body, checked. Only the fields present are returned (for a partial update). */
function personaFields(b: Record<string, unknown>, creating: boolean) {
  const out: Record<string, string | number | null> = {};
  if (creating || b.name !== undefined) out.name = text(b.name, 'name', 60, true);
  if (b.label !== undefined) out.label = text(b.label, 'label', 60);
  if (b.description !== undefined) out.description = text(b.description, 'description', 500);
  if (b.instructions !== undefined) out.instructions = text(b.instructions, 'instructions', 8000);
  if (b.avatarImage !== undefined) {
    if (b.avatarImage !== null && !isPortraitPreset(b.avatarImage) && !isAvatarImage(b.avatarImage)) throw new InputError('Choose a portrait or a smaller image.');
    out.avatar_image = (b.avatarImage as string | null) ?? null;
  }
  if (b.voice !== undefined) {
    if (b.voice !== null && (typeof b.voice !== 'string' || !/^[A-Za-z0-9_.-]{1,40}$/.test(b.voice))) throw new InputError('Pick a voice from the list.');
    out.voice = (b.voice as string | null) ?? null;
  }
  if (b.voiceSpeed !== undefined) {
    if (b.voiceSpeed !== null && (typeof b.voiceSpeed !== 'number' || !(b.voiceSpeed >= 0.7 && b.voiceSpeed <= 1.5))) throw new InputError('Voice speed must be between 0.7x and 1.5x.');
    out.voice_speed = (b.voiceSpeed as number | null) ?? null;
  }
  if (b.voiceLanguage !== undefined) {
    if (b.voiceLanguage !== null && (typeof b.voiceLanguage !== 'string' || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$|^auto$/.test(b.voiceLanguage))) throw new InputError('Pick a language from the list.');
    out.voice_language = (b.voiceLanguage as string | null) ?? null;
  }
  return out;
}

// ---------- image generation ----------

/** Style hints the maker offers; each is added to the person's own words. */
export const AVATAR_STYLES: Record<string, string> = {
  cosmic: 'cosmic being in deep space, glowing nebula, stars, ethereal light, 5th dimension, mystical',
  portrait: 'polished digital portrait, soft studio light',
  anime: 'anime character art, clean line art, vivid colours',
  cyberpunk: 'cyberpunk, neon lights, futuristic city glow',
  robot: 'friendly robot character, sleek metal, glowing eyes',
  fantasy: 'fantasy character art, painterly, dramatic light',
};

export function avatarPrompt(prompt: string, style: string | undefined): string {
  const hint = style && AVATAR_STYLES[style] ? `, ${AVATAR_STYLES[style]}` : '';
  return `Square avatar, head and shoulders of one character, centred, facing the viewer: ${prompt}${hint}. Rich colour, dark background, no text, no watermark, no border.`;
}

const generator = () => {
  const account = process.env.CLOUDFLARE_AI_ACCOUNT_ID ?? '';
  const token = process.env.CLOUDFLARE_AI_TOKEN ?? '';
  return account && token ? { account, token } : null;
};

/** At most this many drawings per workspace per hour, so a stuck button cannot run through the daily allowance. */
const PER_HOUR = 30;
const recent = new Map<string, number[]>();
function allowDrawing(userId: string): boolean {
  const cutoff = Date.now() - 3_600_000;
  const times = (recent.get(userId) ?? []).filter((t) => t > cutoff);
  if (times.length >= PER_HOUR) { recent.set(userId, times); return false; }
  times.push(Date.now());
  recent.set(userId, times);
  return true;
}

type Fetch = typeof fetch;
/** Draws one image; returns a JPEG data URL. `fetchImpl` is for tests. */
export async function drawAvatar(prompt: string, style: string | undefined, fetchImpl: Fetch = fetch): Promise<string> {
  const g = generator();
  if (!g) throw new InputError('Image generation is not set up on this server.');
  const res = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(g.account)}/ai/run/@cf/black-forest-labs/flux-1-schnell`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${g.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: avatarPrompt(prompt, style), steps: 6, seed: Math.floor(Math.random() * 2 ** 31) }),
    signal: AbortSignal.timeout(60_000),
  });
  const body = await res.json().catch(() => null) as { success?: boolean; result?: { image?: string }; errors?: { message?: string }[] } | null;
  const image = body?.result?.image;
  if (!res.ok || !image || !/^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(image)) {
    const why = body?.errors?.[0]?.message;
    console.warn('[avatars] generation failed', res.status, why ?? '');
    throw new Error(res.status === 429 ? 'The image service is busy. Try again in a minute.' : 'Could not draw that avatar. Try different words.');
  }
  return `data:image/jpeg;base64,${image}`;
}

// ---------- routes ----------

export const avatarsApi = new Hono<AuthVars>();
avatarsApi.use('*', requireUser);

const guard = async (c: Context<AuthVars>, fn: () => Promise<Response> | Response) => {
  try { return await fn(); } catch (e) {
    if (e instanceof InputError) return c.json({ error: e.message }, 400);
    return c.json({ error: e instanceof Error ? e.message : 'Something went wrong' }, 502);
  }
};

avatarsApi.get('/', (c) => {
  const rows = db.prepare('SELECT id, name, image FROM avatars WHERE user_id=? ORDER BY created_at DESC').all(c.get('user').id);
  return c.json({ avatars: rows, generate: { available: !!generator(), styles: Object.keys(AVATAR_STYLES) } });
});

avatarsApi.post('/', (c) => guard(c, async () => {
  const b = await optionalJsonBody(c);
  if (!b) return badJson(c);
  const userId = c.get('user').id;
  const name = text(b.name, 'name', 60) || 'My avatar';
  if (!isAvatarImage(b.image)) throw new InputError('That image is too big or not a JPEG. Try again from the maker.');
  const count = (db.prepare('SELECT COUNT(*) n FROM avatars WHERE user_id=?').get(userId) as { n: number }).n;
  if (count >= MAX_AVATARS) throw new InputError(`You can keep up to ${MAX_AVATARS} avatars. Delete one to save another.`);
  const avatar = { id: newId('avt'), name, image: b.image };
  db.prepare('INSERT INTO avatars(id,user_id,name,image,created_at) VALUES (?,?,?,?,?)').run(avatar.id, userId, name, avatar.image, now());
  return c.json({ avatar });
}));

avatarsApi.delete('/:id', (c) => {
  const r = db.prepare('DELETE FROM avatars WHERE id=? AND user_id=?').run(c.req.param('id'), c.get('user').id);
  return r.changes ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
});

avatarsApi.post('/generate', (c) => guard(c, async () => {
  const b = await optionalJsonBody(c);
  if (!b) return badJson(c);
  const prompt = text(b.prompt, 'description', 400);
  if (!prompt) throw new InputError('Describe the avatar you want.');
  const style = typeof b.style === 'string' && AVATAR_STYLES[b.style] ? b.style : undefined;
  if (!generator()) return c.json({ error: 'Image generation is not set up on this server.' }, 503);
  if (!allowDrawing(c.get('user').id)) return c.json({ error: `That is ${PER_HOUR} drawings this hour. Try again later.` }, 429);
  return c.json({ image: await drawAvatar(prompt, style) });
}));

export const personasApi = new Hono<AuthVars>();
personasApi.use('*', requireUser);

personasApi.get('/', (c) => {
  const rows = db.prepare('SELECT * FROM personas WHERE user_id=? ORDER BY name COLLATE NOCASE').all(c.get('user').id);
  return c.json({ personas: rows.map(personaOf) });
});

personasApi.post('/', (c) => guard(c, async () => {
  const b = await optionalJsonBody(c);
  if (!b) return badJson(c);
  const userId = c.get('user').id;
  const f = personaFields(b, true);
  const count = (db.prepare('SELECT COUNT(*) n FROM personas WHERE user_id=?').get(userId) as { n: number }).n;
  if (count >= MAX_PERSONAS) throw new InputError(`You can keep up to ${MAX_PERSONAS} personas. Delete one to save another.`);
  const id = newId('prs');
  const t = now();
  db.prepare(`INSERT INTO personas(id,user_id,name,label,description,instructions,avatar_image,voice,voice_speed,voice_language,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, userId, f.name, f.label ?? '', f.description ?? '', f.instructions ?? '',
    f.avatar_image ?? null, f.voice ?? null, f.voice_speed ?? null, f.voice_language ?? null, t, t);
  return c.json({ persona: personaOf(db.prepare('SELECT * FROM personas WHERE id=?').get(id)) });
}));

personasApi.patch('/:id', (c) => guard(c, async () => {
  const b = await optionalJsonBody(c);
  if (!b) return badJson(c);
  const userId = c.get('user').id;
  const id = c.req.param('id');
  if (!db.prepare('SELECT 1 FROM personas WHERE id=? AND user_id=?').get(id, userId)) return c.json({ error: 'not found' }, 404);
  const f = personaFields(b, false);
  const cols = Object.keys(f);
  if (cols.length) {
    db.prepare(`UPDATE personas SET ${cols.map((k) => `${k}=?`).join(', ')}, updated_at=? WHERE id=? AND user_id=?`).run(...cols.map((k) => f[k]), now(), id, userId);
  }
  return c.json({ persona: personaOf(db.prepare('SELECT * FROM personas WHERE id=?').get(id)) });
}));

personasApi.delete('/:id', (c) => {
  const r = db.prepare('DELETE FROM personas WHERE id=? AND user_id=?').run(c.req.param('id'), c.get('user').id);
  return r.changes ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
});
