import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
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

/**
 * The backup when Ollama Cloud fails (no answer, 429 or 5xx) or no Ollama key is saved: a provider from the computer's
 * own Hermes settings, FREE_FALLBACK (default modal-deepseek; "none" turns it off). Its key is fetched here, on the
 * server, by its own key_cmd (or api_key), and like the Ollama key it never reaches the bot.
 */
export const FREE_FALLBACK = (process.env.FREE_FALLBACK ?? 'modal-deepseek').trim();
type Target = { name: string; url: string; key: string; model: string };
let fallbackCache: { at: number; target: Target | null } | null = null;

function runKeyCmd(cmd: string): Promise<string> {
  return new Promise((resolve) => {
    execFile('sh', ['-c', cmd], { timeout: 10_000, maxBuffer: 64 * 1024 }, (err, out) => resolve(err ? '' : String(out).trim()));
  });
}

export async function fallbackTarget(): Promise<Target | null> {
  if (!FREE_FALLBACK || FREE_FALLBACK === 'none') return null;
  if (fallbackCache && Date.now() - fallbackCache.at < 10 * 60_000) return fallbackCache.target;
  let target: Target | null = null;
  try {
    const cfg: any = YAML.parse(fs.readFileSync(path.join(env.hermesHome, 'config.yaml'), 'utf8'));
    const p = cfg?.providers?.[FREE_FALLBACK];
    const model = p?.default_model ?? (p?.models && typeof p.models === 'object' ? Object.keys(p.models)[0] : undefined);
    const key = p?.api_key ? String(p.api_key) : p?.key_cmd ? await runKeyCmd(String(p.key_cmd)) : '';
    if (p?.api && model && key) target = { name: FREE_FALLBACK, url: String(p.api).replace(/\/+$/, ''), key, model: String(model) };
  } catch { /* no settings, or not readable: no backup */ }
  fallbackCache = { at: Date.now(), target };
  return target;
}

/** Ollama Cloud first, then the backup; the first answer that is not a failure is the one passed back. */
async function complete(body: any, accept: string): Promise<Response | Error> {
  const targets: Target[] = [];
  const key = ollamaKey();
  if (key) targets.push({ name: 'ollama-cloud', url: OLLAMA_CLOUD_URL, key, model: env.freeModel });
  const fb = await fallbackTarget();
  if (fb) targets.push(fb);
  if (!targets.length) return new Error('No Ollama Cloud key is saved on this server (Settings → Subscriptions), and no backup is set.');
  let last: Response | Error = new Error('no model answered');
  for (const [i, t] of targets.entries()) {
    const up = await fetch(`${t.url}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${t.key}`, accept },
      body: JSON.stringify({ ...body, model: t.model }), // held to the free model, whatever was asked
      signal: AbortSignal.timeout(15 * 60_000),
    }).catch((e) => e as Error);
    const failed = up instanceof Error || up.status === 429 || up.status >= 500;
    if (!failed || i === targets.length - 1) return up;
    console.warn(`[free-llm] ${t.name} failed (${up instanceof Error ? up.message : up.status}); trying ${targets[i + 1].name}`);
    if (!(up instanceof Error)) await up.body?.cancel().catch(() => {});
    last = up;
  }
  return last;
}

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
  const rest = c.req.path.replace(/^.*\/v1\//, '');
  if (c.req.method === 'GET' && rest === 'models') {
    return c.json({ object: 'list', data: [{ id: env.freeModel, object: 'model', owned_by: 'ollama-cloud' }] });
  }
  if (c.req.method !== 'POST' || rest !== 'chat/completions') return c.json({ error: { message: 'not found' } }, 404);
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ error: { message: 'body must be JSON' } }, 400); }
  const up = await complete(body, c.req.header('accept') ?? 'application/json');
  if (up instanceof Error) return c.json({ error: { message: `The free model did not answer: ${up.message}` } }, 502);
  return new Response(up.body, { status: up.status, headers: { 'content-type': up.headers.get('content-type') ?? 'application/json', 'cache-control': 'no-store' } });
}
