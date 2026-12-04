import crypto from 'node:crypto';
import type { Context } from 'hono';
import { db } from './db.js';
import { env } from './env.js';
import { savedKeys } from './provider-keys.js';

/**
 * The free model for other accounts' bots (the demo among them), served through Bot HQ: FREE_PROVIDER=hq-free.
 *
 * A bot of another account can run commands on the computer, so any key written into its settings could be read out
 * by whoever is chatting with it. So its settings name Bot HQ, with the bot's own token, and Bot HQ passes the request
 * on to Ollama Cloud with the owner's key (Settings → Subscriptions → Ollama Cloud, or OLLAMA_API_KEY). The key never
 * leaves the server, and every request is held to FREE_MODEL, so a bot cannot spend the key on any other model.
 */
export const HQ_FREE = 'hq-free';
export const OLLAMA_CLOUD_URL = (process.env.OLLAMA_CLOUD_URL ?? 'https://ollama.com/v1').replace(/\/+$/, '');

const ollamaKey = () => savedKeys()['ollama-cloud'] || process.env.OLLAMA_API_KEY || '';

/** The provider entry a bot's config.yaml gets for the free model: Bot HQ's address, and the bot's own token. */
export function hqFreeEntry(botId: string, token: string, model = env.freeModel) {
  return {
    name: `${model} on Ollama Cloud (through Bot HQ)`,
    api: `${env.mcpBaseUrl}/api/free-llm/${botId}/v1`,
    transport: 'chat_completions',
    default_model: model,
    discover_models: false,
    context_length: 128000,
    key_cmd: `printf %s ${token}`,
    models: [model],
  };
}

/** Whose bot this token is, if it is genuine and the bot exists. */
function botFor(c: Context, mcpToken: (botId: string) => string): string | null {
  const botId = c.req.param('botId') ?? '';
  const given = Buffer.from((c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(mcpToken(botId));
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return null;
  return db.prepare('SELECT 1 FROM bots WHERE id=?').get(botId) ? botId : null;
}

/** GET …/v1/models and POST …/v1/chat/completions, passed on to Ollama Cloud. */
export async function freeLlm(c: Context, mcpToken: (botId: string) => string): Promise<Response> {
  if (env.freeProvider !== HQ_FREE) return c.json({ error: { message: 'The free model is not served through Bot HQ here.' } }, 404);
  if (!botFor(c, mcpToken)) return c.json({ error: { message: 'unauthorized' } }, 401);
  const key = ollamaKey();
  if (!key) return c.json({ error: { message: 'No Ollama Cloud key is saved on this server (Settings → Subscriptions).' } }, 503);
  const rest = c.req.path.replace(/^.*\/v1\//, '');
  if (c.req.method === 'GET' && rest === 'models') {
    return c.json({ object: 'list', data: [{ id: env.freeModel, object: 'model', owned_by: 'ollama-cloud' }] });
  }
  if (c.req.method !== 'POST' || rest !== 'chat/completions') return c.json({ error: { message: 'not found' } }, 404);
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ error: { message: 'body must be JSON' } }, 400); }
  body.model = env.freeModel; // held to the free model, whatever was asked
  const up = await fetch(`${OLLAMA_CLOUD_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, accept: c.req.header('accept') ?? 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15 * 60_000),
  }).catch((e) => e as Error);
  if (up instanceof Error) return c.json({ error: { message: `Ollama Cloud did not answer: ${up.message}` } }, 502);
  return new Response(up.body, { status: up.status, headers: { 'content-type': up.headers.get('content-type') ?? 'application/json', 'cache-control': 'no-store' } });
}
