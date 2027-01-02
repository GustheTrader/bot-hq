import { Hono } from 'hono';
import { db, now } from './db.js';
import { env } from './env.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { emitBot, getBot, getBotRow } from './store.js';
import { runInBotQueue } from './agent/loop.js';
import { grokModelIds, restartEngine } from './engine.js';
import { GROK_PROVIDER, centralBotId, crewFor } from './grok-central.js';
import { openModelReady } from './free-llm.js';
import { ownsComputer } from './computer-owner.js';
import { UserError, createBot } from './routes.js';
import { onSignInChange, signedIn } from './user-models.js';

/**
 * Bot Central's page: whether Grok is signed in, its bot, the Grok models it can run on and the crew it leads.
 * The sign-in itself is the one under Settings → Subscriptions (/api/me/models/grok/…).
 */
export const grokCentralApi = new Hono<AuthVars>();
grokCentralApi.use('*', requireUser);

/** Where "Grok Bot" under Bot Central goes when no bot of one's own is set. */
export const GROK_HOME = 'https://grok.com/';

/** GROK_BOT_URL, the owner's own bot on grok.com, when it is an https address on Grok's sites; else Grok's home page. */
export function grokBotUrl(raw = process.env.GROK_BOT_URL): string {
  try {
    const url = new URL((raw ?? '').trim());
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port && /^(www\.)?(grok\.com|x\.ai)$/.test(url.hostname)) return url.href;
  } catch { /* unset, or not an address */ }
  return GROK_HOME;
}

/** The sidebar's Grok Bot link. The set bot is in the owner's Grok account, so only the owner is sent to it. */
grokCentralApi.get('/bot-link', (c) => {
  const user = c.get('user');
  return c.json({ url: ownsComputer(user.actorId ?? user.id) ? grokBotUrl() : GROK_HOME });
});

grokCentralApi.get('/', async (c) => {
  const user = c.get('user');
  const botId = centralBotId(user.id);
  const row = botId ? getBotRow(botId) : null;
  const on = signedIn(user.id, 'grok');
  const models = on ? await grokModelIds(user.id) : [];
  return c.json({
    signedIn: on,
    // A team member sees the owner's Grok but may not sign it in or out.
    manage: !ownsComputer(user.id) || (user.actorId ?? user.id) === user.id,
    botId,
    onGrok: row ? row.provider === GROK_PROVIDER && (row.harness ?? 'hermes') === 'hermes' : null,
    models,
    openModel: { id: env.freeModel, ready: on && openModelReady() },
    crew: botId ? crewFor(user.id, botId) : [],
  });
});

/** The server's Grok model when this plan lists it, else the plan's first. Never none: the turn would then ask Grok for the engine's own default model. */
const defaultModel = (models: string[]) => (models.includes(env.xaiModel) ? env.xaiModel : models[0] ?? env.xaiModel);

/** Makes the workspace's Grok bot, or returns the one there is. */
grokCentralApi.post('/setup', async (c) => {
  const userId = c.get('user').id;
  if (!signedIn(userId, 'grok')) return c.json({ error: 'Sign in to Grok first.' }, 409);
  const models = centralBotId(userId) ? [] : await grokModelIds(userId, { wait: true });
  // Nothing is awaited between this check and the insert, so two open tabs cannot make two.
  const have = centralBotId(userId);
  if (have) return c.json({ bot: getBot(have) });
  try {
    return c.json({ bot: createBot(userId, {
      name: 'Bot Central', label: 'Lead', description: 'Plans the work, hands it to the agents and open models that cost less, and checks what comes back.',
      avatarShape: 'sparkle', avatarColor: 'black', central: { provider: GROK_PROVIDER, model: defaultModel(models) },
    }) });
  } catch (e) {
    if (e instanceof UserError) return c.json({ error: e.message }, 409);
    throw e;
  }
});

/** Picks the Grok model; also puts the bot back on Grok if its engine was changed elsewhere. */
grokCentralApi.patch('/model', async (c) => {
  const userId = c.get('user').id;
  const botId = centralBotId(userId);
  if (!botId) return c.json({ error: 'Bot Central is not set up yet.' }, 404);
  const { model } = ((await c.req.json().catch(() => null)) ?? {}) as { model?: unknown };
  const models = await grokModelIds(userId, { wait: true });
  if (model !== null && (typeof model !== 'string' || !models.includes(model))) return c.json({ error: 'Pick one of the Grok models listed.' }, 400);
  db.prepare("UPDATE bots SET harness='hermes', provider=?, model=?, updated_at=? WHERE id=?").run(GROK_PROVIDER, model ?? defaultModel(models), now(), botId);
  emitBot(botId);
  return c.json({ bot: getBot(botId) });
});

// Bots on Grok use the computer's Grok sign-in itself (engine.ts), so they start again when that changes. In the bot's own queue: a turn under way finishes first. (Other accounts: engine.ts.)
onSignInChange((userId, p) => {
  if (p !== 'grok' || !ownsComputer(userId)) return;
  const onGrok = db.prepare("SELECT id FROM bots WHERE user_id=? AND engine='managed' AND (central=1 OR provider=?)").all(userId, GROK_PROVIDER) as { id: string }[];
  for (const { id } of onGrok) runInBotQueue(id, () => restartEngine(id)).catch((e) => console.warn('[grok-central] restart after a sign-in change failed', e?.message ?? e));
});
