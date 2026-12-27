import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import type { Context } from 'hono';
import { db } from './db.js';
import { env } from './env.js';
import { backupTarget } from './cloudflare-ai.js';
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
 * The first backup when Ollama Cloud fails or no Ollama key is saved (the second is Cloudflare): a provider from the computer's
 * own Hermes settings, FREE_FALLBACK (default modal-deepseek; "none" turns it off). Its key is fetched here, on the
 * server, by its own key_cmd (or api_key), and like the Ollama key it never reaches the bot.
 */
export const FREE_FALLBACK = (process.env.FREE_FALLBACK ?? 'modal-deepseek').trim();
type Target = { name: string; url: string; key: string; model: string; headers?: Record<string, string> };
/** Only a backup that was found is kept (10 minutes): one failed lookup is tried again on the next request. */
let fallbackCache: { at: number; target: Target } | null = null;

/** The key a key_cmd printed: one line, or Hermes' JSON form with access_token. Anything else is no key. */
export function keyFromOutput(out: string): string {
  const text = out.trim();
  if (!text) return '';
  if (text.startsWith('{')) {
    try { const j = JSON.parse(text); return typeof j?.access_token === 'string' ? j.access_token.trim() : ''; } catch { return ''; }
  }
  return text.includes('\n') ? '' : text;
}

function runKeyCmd(cmd: string): Promise<string> {
  return new Promise((resolve) => {
    execFile('sh', ['-c', cmd], { timeout: 10_000, maxBuffer: 64 * 1024 }, (err, out) => {
      // Never the command itself in the log: it may hold the key.
      if (err) { console.warn(`[free-llm] the ${FREE_FALLBACK} key could not be fetched (its key_cmd failed)`); resolve(''); return; }
      const key = keyFromOutput(String(out));
      if (!key) console.warn(`[free-llm] the ${FREE_FALLBACK} key_cmd printed no usable key`);
      resolve(key);
    });
  });
}

/** The backup's entry in the computer's Hermes settings, and its model. Throws when the settings can't be read. */
function fallbackSettings(): { p: any; model: unknown } {
  const cfg: any = YAML.parse(fs.readFileSync(path.join(env.hermesHome, 'config.yaml'), 'utf8'));
  const p = cfg?.providers?.[FREE_FALLBACK];
  const models = p?.models;
  return { p, model: p?.default_model ?? (Array.isArray(models) ? models[0] : models && typeof models === 'object' ? Object.keys(models)[0] : undefined) };
}

export async function fallbackTarget(): Promise<Target | null> {
  if (!FREE_FALLBACK || FREE_FALLBACK === 'none') return null;
  if (fallbackCache && Date.now() - fallbackCache.at < 10 * 60_000) return fallbackCache.target;
  try {
    const { p, model } = fallbackSettings();
    // key_cmd first, as Hermes does, so a key that rotates is the one used.
    const key = p?.key_cmd ? await runKeyCmd(String(p.key_cmd)) : p?.api_key ? String(p.api_key) : '';
    if (p?.api && model && key) {
      fallbackCache = { at: Date.now(), target: { name: FREE_FALLBACK, url: String(p.api).replace(/\/+$/, ''), key, model: String(model) } };
      return fallbackCache.target;
    }
  } catch { /* no settings, or not readable: no backup this time */ }
  return null;
}

/** Whether anything is set up to answer as the free model (not whether it answers right now). Never runs a key_cmd: pages ask this. */
export function openModelReady(): boolean {
  if (ollamaKey() || backupTarget()) return true;
  if (!FREE_FALLBACK || FREE_FALLBACK === 'none') return false;
  try { const { p, model } = fallbackSettings(); return !!(p?.api && model && (p.key_cmd || p.api_key)); } catch { return false; }
}

/** Set when neither Ollama Cloud nor any backup is set up: a configuration problem (503), not a failed answer (502). */
export class NotSetUp extends Error {}

const callModel = (t: Target, body: any, accept: string) => fetch(`${t.url}/chat/completions`, {
  method: 'POST',
  headers: { ...t.headers, 'content-type': 'application/json', authorization: `Bearer ${t.key}`, accept },
  body: JSON.stringify({ ...body, model: t.model }), // held to the free model, whatever was asked
  signal: AbortSignal.timeout(15 * 60_000),
}).catch((e) => e as Error);

/** No answer, busy, broken, or this server's key refused or out of credit (401, 402, 403): the bot can't fix any of those. */
const failed = (up: Response | Error) => up instanceof Error || [401, 402, 403, 429].includes(up.status) || up.status >= 500;

/**
 * Ollama Cloud first, then FREE_FALLBACK, then an open model on Cloudflare (docs/CLOUDFLARE.md). A backup is looked up
 * only once everything before it has failed, so a healthy request never waits on a backup's key_cmd.
 */
export async function complete(body: any, accept: string, onTarget?: (t: { name: string; model: string }) => void): Promise<Response | Error> {
  const key = ollamaKey();
  const targets: (() => Promise<Target | null> | Target | null)[] = [
    () => (key ? { name: 'ollama-cloud', url: OLLAMA_CLOUD_URL, key, model: env.freeModel } : null),
    fallbackTarget,
    backupTarget,
  ];
  let last: { name: string; up: Response | Error } | null = null;
  for (const find of targets) {
    const t = await find();
    if (!t) continue;
    if (last) {
      console.warn(`[free-llm] ${last.name} failed (${last.up instanceof Error ? last.up.message : last.up.status}); trying ${t.name}`);
      if (!(last.up instanceof Error)) await last.up.body?.cancel().catch(() => {});
    }
    last = { name: t.name, up: await callModel(t, body, accept) };
    if (!failed(last.up)) { onTarget?.({ name: t.name, model: t.model }); break; }
  }
  return last?.up ?? new NotSetUp('No Ollama Cloud key is saved on this server (Settings → Subscriptions), and no backup is set up.');
}

/** The model used its whole allowance thinking. Asking again with more room can work. */
export class OutOfRoom extends Error {}

/**
 * One chat completion on the free model, for Bot HQ's own work (the Research Lab). Returns the reply text.
 * `json` asks for a JSON object back.
 */
export async function freeChat(messages: { role: 'system' | 'user' | 'assistant'; content: string }[], opts: { json?: boolean; maxTokens?: number; onUsage?: (tokens: number, promptTokens: number) => void; onTarget?: (t: { name: string; model: string }) => void } = {}): Promise<string> {
  const body: any = { messages, stream: false, max_tokens: opts.maxTokens ?? 8000, temperature: 0.2 };
  if (opts.json) body.response_format = { type: 'json_object' };
  const up = await complete(body, 'application/json', opts.onTarget);
  if (up instanceof Error) throw up;
  const data: any = await up.json().catch(() => null);
  if (!up.ok) throw new Error(`The model failed (${up.status}): ${String(data?.error?.message ?? '').slice(0, 200)}`);
  // Tokens are spent even when the answer comes back empty, so they are counted first.
  const used = Number(data?.usage?.total_tokens) || 0;
  if (used) opts.onUsage?.(used, Math.min(used, Number(data?.usage?.prompt_tokens) || 0));
  const choice = data?.choices?.[0];
  const text = String(choice?.message?.content ?? '');
  // Reasoning models can spend the whole token budget thinking and return no answer: say so instead of returning ''.
  if (!text.trim()) throw choice?.finish_reason === 'length' ? new OutOfRoom('The model ran out of room before answering.') : new Error('The model returned an empty answer.');
  return text;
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
  if (up instanceof NotSetUp) return c.json({ error: { message: up.message } }, 503);
  if (up instanceof Error) return c.json({ error: { message: `The free model did not answer: ${up.message}` } }, 502);
  return new Response(up.body, { status: up.status, headers: { 'content-type': up.headers.get('content-type') ?? 'application/json', 'cache-control': 'no-store' } });
}
