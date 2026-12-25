import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import { fireCheckin, getCheckins, setCheckins } from './proactive.js';
import { jsonObject } from './lib/json.js';

/** /api/checkins: proactive check-in settings for the primary bot. */
export const checkinsApi = new Hono<AuthVars>();
checkinsApi.use('*', requireUser);

checkinsApi.get('/', (c) => c.json(getCheckins(c.get('user').id)));

checkinsApi.put('/', async (c) => {
  const body = await jsonObject<{ enabled?: boolean; times?: string[]; timezone?: string; instructions?: string }>(c);
  if (!body) return c.json({ error: 'expected a JSON object of the check-in settings' }, 400);
  try {
    return c.json(setCheckins(c.get('user').id, body));
  } catch (e: any) {
    return c.json({ error: e?.message ?? String(e) }, 400);
  }
});

/** Trigger a check-in now (for testing / "check in with me" button). */
checkinsApi.post('/now', (c) => {
  fireCheckin(c.get('user').id, 0, true);
  return c.json({ ok: true });
});
