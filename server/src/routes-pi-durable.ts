import { Hono } from 'hono';
import { env } from './env.js';
import { openModelReady } from './free-llm.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { DurableError, listJobs, piDurableAllowed, piDurableBotId, stopJob } from './pi-durable.js';
import { UserError, createBot } from './routes.js';
import { getBot } from './store.js';

/** /api/hermes-pi: the Hermes + Pi page under Bot Central, its bot and that bot's durable jobs (pi-durable.ts). */
export const hermesPiApi = new Hono<AuthVars>();
hermesPiApi.use('*', requireUser);

hermesPiApi.get('/', (c) => {
  const userId = c.get('user').id;
  const allowed = piDurableAllowed(userId);
  const botId = allowed ? piDurableBotId(userId) : null;
  return c.json({ allowed, botId, model: { id: env.freeModel, ready: allowed && openModelReady() }, jobs: botId ? listJobs(botId) : [] });
});

/** Makes the workspace's Hermes + Pi bot, or returns the one there is. */
hermesPiApi.post('/setup', (c) => {
  const userId = c.get('user').id;
  if (!piDurableAllowed(userId)) return c.json({ error: 'Hermes + Pi is only for the owner of this computer.' }, 403);
  const have = piDurableBotId(userId);
  if (have) return c.json({ bot: getBot(have) });
  try {
    return c.json({ bot: createBot(userId, {
      name: 'Hermes + Pi', label: 'Long jobs', description: 'Plans long work, hands it to a durable Pi worker that carries on after restarts, and checks what comes back.',
      piDurable: true,
    }) });
  } catch (e) {
    if (e instanceof UserError) return c.json({ error: e.message }, 409);
    throw e;
  }
});

hermesPiApi.post('/jobs/:id/stop', async (c) => {
  const botId = piDurableBotId(c.get('user').id);
  if (!botId) return c.json({ error: 'There is no such job.' }, 404);
  try { return c.json({ job: await stopJob(botId, c.req.param('id')) }); } catch (e) {
    if (e instanceof DurableError) return c.json({ error: e.message }, e.status);
    throw e;
  }
});
