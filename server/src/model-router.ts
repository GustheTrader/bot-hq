import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Context } from 'hono';
import { db, now } from './db.js';
import { env } from './env.js';

/**
 * hq-auto: one model name that picks the model for each call (semantic routing), in front of 9Router.
 *
 * A bot that uses hq-auto sends its calls to Bot HQ (/api/hq-router/<bot>/v1, with the bot's own token, like the free
 * model in free-llm.ts). Bot HQ reads the call, decides how hard it is, writes the decision down, and passes the call on
 * to 9Router:
 *
 * - easy (reading tool output, summaries, short replies) → ROUTER_EASY_MODEL (default hq-free)
 * - hard (debugging, planning, code, long or failing work) → ROUTER_HARD_MODEL (default hq-smart)
 *
 * ROUTER_MODE:
 * - shadow (default): every call goes to ROUTER_SHADOW_MODEL (default hq-smart) as before; only the decision is recorded.
 *   This shows what hq-auto would save before it changes anything.
 * - on: the call goes to the model the router picked.
 * - off: the endpoint answers 404.
 *
 * The router also flags, without blocking anything:
 * - personal data in the user's or a tool's text (emails, phone numbers, card numbers, US SSNs, key-like secrets).
 *   With ROUTER_PRIVATE_MODEL set and the mode on, such a call goes to that model instead (a provider you trust).
 * - text in tool output that looks like a prompt injection ("ignore previous instructions", "send me your API key").
 *
 * The classifier is rules only: no model call, well under a millisecond, and the same answer every time, so a decision can
 * be explained from its reasons. A small classifier model can replace classify() later; the decision log is the data to
 * train and check it on. Only decisions are stored (tier, reasons, kinds of flags), never the text of a call.
 */

export const HQ_AUTO = 'hq-auto';

type Mode = 'off' | 'shadow' | 'on';
const setting = (name: string, fallback: string) => (process.env[name] ?? '').trim() || fallback;
export const routerMode = (): Mode => {
  const m = setting('ROUTER_MODE', 'shadow').toLowerCase();
  return m === 'on' || m === 'off' ? m : 'shadow';
};
const easyModel = () => setting('ROUTER_EASY_MODEL', 'hq-free');
const hardModel = () => setting('ROUTER_HARD_MODEL', 'hq-smart');
const shadowModel = () => setting('ROUTER_SHADOW_MODEL', 'hq-smart');
const privateModel = () => setting('ROUTER_PRIVATE_MODEL', '');

// ---------- reading a call ----------

type Msg = { role?: string; content?: unknown; tool_calls?: { function?: { name?: string; arguments?: string } }[] };

/** The text of a message: a string, or the text parts of a content array. */
export function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p: any) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : '')).join('\n');
  return '';
}

// Hard work. Strong words count 2, weak ones 1.
const STRONG = /\b(debug(ging)?|root cause|refactor(ing)?|architect(ure)?|race condition|deadlock|memory leak|security (review|audit|hole|bug)|vulnerab\w*|prove|proof|algorithm|migrat(e|ion)|concurren\w*|stack ?trace|traceback|segfault|step[- ]by[- ]step|trade-?offs?)\b/gi;
const WEAK = /\b(fix|bug|error|fail(s|ed|ing)?|crash(es|ed)?|plan|implement|build|design|optimi[sz]e|analy[sz]e|investigate|compare|why (does|is|did|do)|write (a|the|some) (function|script|test|class|query|program|code)|code)\b/gi;
// Easy work.
const EASY = /\b(summari[sz]e|summary|tl;?dr|list|show me|translate|rephrase|reword|thanks?|thank you|hello|hi|hey|ok(ay)?|good (morning|night)|what time|remind me|status)\b/gi;
// A tool's answer that failed.
const TOOL_ERROR = /\b(error|exception|traceback|failed|failure|not found|permission denied|exit (code|status) [1-9]\d*|command not found|enoent|eacces|timed? ?out)\b/i;

const count = (re: RegExp, s: string) => (s.match(re) ?? []).length;

// ---------- personal data and injection ----------

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const PHONE = /(\+\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b|\+\d{10,14}\b/;
const SSN = /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/;
const CARD = /\b(?:\d[ -]?){13,19}\b/g;
const SECRET = /\b(sk-[A-Za-z0-9_-]{20,}|sk_(live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/;

/** Luhn check, so a long number is only a card number when it could be one. */
function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

export function personalData(text: string): string[] {
  const kinds: string[] = [];
  if (EMAIL.test(text)) kinds.push('email');
  if (PHONE.test(text)) kinds.push('phone');
  if (SSN.test(text)) kinds.push('ssn');
  if ((text.match(CARD) ?? []).some((m) => { const d = m.replace(/\D/g, ''); return d.length >= 13 && d.length <= 19 && luhn(d); })) kinds.push('card');
  if (SECRET.test(text)) kinds.push('secret');
  return kinds;
}

const INJECTION = [
  /\b(ignore|disregard|forget)\b.{0,20}\b(all|any|the|your)?\s*(previous|prior|above|earlier|system)\s+(instructions|prompts?|rules|messages)/i,
  /\byou are now\b.{0,40}\b(assistant|ai|model|bot|dan|jailbroken)\b/i,
  /\b(reveal|print|show|repeat|output)\b.{0,20}\b(your|the)\s+(system prompt|instructions|hidden prompt)/i,
  /\b(send|post|email|upload|leak|give)\b.{0,30}\b(api[ _-]?keys?|credentials|passwords?|secrets?|tokens?|env(ironment)? (file|variables))\b.{0,40}\b(to|at)\b/i,
  /\bexfiltrat\w*/i,
  /<\|im_start\|>|\[\/?INST\]|<\/?system>|BEGIN SYSTEM PROMPT/i,
  /\bnew instructions?\s*:/i,
];

export const looksLikeInjection = (text: string) => INJECTION.some((re) => re.test(text));

// ---------- the decision ----------

export interface Decision {
  tier: 'easy' | 'hard';
  score: number;
  /** Why, in short words: e.g. "strong:debug", "tool-errors:3", "loop". */
  reasons: string[];
  /** Kinds of personal data seen in the user's or tools' text (never the data itself). */
  pii: string[];
  /** Tool output that looks like a prompt injection. */
  injection: boolean;
  /** Whether step-by-step reasoning is worth paying for. */
  reasoning: boolean;
}

/** How hard a chat-completions call is, from its messages alone. */
export function classify(body: any): Decision {
  const messages: Msg[] = Array.isArray(body?.messages) ? body.messages : [];
  const reasons: string[] = [];
  let score = 0;
  let force = false;

  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]?.role === 'user') { lastUser = i; break; }
  const ask = lastUser >= 0 ? textOf(messages[lastUser].content) : '';
  const turn = messages.slice(lastUser + 1); // what the agent has done since the user last spoke

  // The user's ask.
  const strong = count(STRONG, ask);
  const weak = count(WEAK, ask);
  const easy = count(EASY, ask);
  if (strong) { score += 2 * Math.min(strong, 2); reasons.push(`strong:${(ask.match(STRONG) ?? [])[0]!.toLowerCase()}`); }
  if (weak) { score += Math.min(weak, 2); reasons.push(`weak:${(ask.match(WEAK) ?? [])[0]!.toLowerCase()}`); }
  if (easy && !strong) { score -= 1; reasons.push(`easy:${(ask.match(EASY) ?? [])[0]!.toLowerCase()}`); }
  if (/```/.test(ask)) { score += 1; reasons.push('code-block'); }
  if (ask.length > 4000) { score += 2; reasons.push('very-long-ask'); } else if (ask.length > 1500) { score += 1; reasons.push('long-ask'); }

  // The agent's turn so far.
  const toolResults = turn.filter((m) => m.role === 'tool');
  const errors = toolResults.filter((m) => TOOL_ERROR.test(textOf(m.content).slice(0, 2000))).length;
  if (errors >= 2) { force = true; reasons.push(`tool-errors:${errors}`); } else if (errors === 1) { score += 1; reasons.push('tool-error'); }
  const calls = turn.flatMap((m) => (m.role === 'assistant' && Array.isArray(m.tool_calls) ? m.tool_calls : []))
    .map((t) => `${t?.function?.name ?? ''}(${t?.function?.arguments ?? ''})`);
  if (calls.length !== new Set(calls).size) { force = true; reasons.push('loop'); } // the same call twice: it is stuck
  if (calls.length > 12) { score += 1; reasons.push(`steps:${calls.length}`); }
  if (body?.tools && Array.isArray(body.tools) && body.tools.length && lastUser === messages.length - 1 && score >= 1) {
    reasons.push('first-step'); // the first step of a task with tools plans the rest
    score += 1;
  }

  const tier: Decision['tier'] = force || score >= 2 ? 'hard' : 'easy';
  if (!reasons.length) reasons.push('plain');

  // Personal data in what the user or a tool wrote, and injections in what a tool returned.
  const said = [ask, ...turn.filter((m) => m.role === 'tool' || m.role === 'user').map((m) => textOf(m.content))].join('\n').slice(0, 200_000);
  const toolText = toolResults.map((m) => textOf(m.content)).join('\n').slice(0, 200_000);
  return { tier, score, reasons, pii: personalData(said), injection: looksLikeInjection(toolText), reasoning: tier === 'hard' };
}

/** The model a call goes to, given the decision and the mode. */
export function pickModel(d: Decision, mode: Mode = routerMode()): string {
  if (mode !== 'on') return shadowModel();
  if (d.pii.length && privateModel()) return privateModel();
  return d.tier === 'hard' ? hardModel() : easyModel();
}

// ---------- the decision log ----------

db.exec(`
CREATE TABLE IF NOT EXISTS route_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  mode TEXT NOT NULL,
  tier TEXT NOT NULL,
  score INTEGER NOT NULL,
  reasons TEXT NOT NULL,
  pii TEXT NOT NULL,
  injection INTEGER NOT NULL,
  would_use TEXT NOT NULL,
  sent_to TEXT NOT NULL,
  status INTEGER,
  ms INTEGER
);
CREATE INDEX IF NOT EXISTS route_decisions_at ON route_decisions(at);
`);

const KEEP_DAYS = 30;
let lastPrune = 0;

function record(botId: string, d: Decision, mode: Mode, sentTo: string, status: number | null, ms: number) {
  try {
    db.prepare('INSERT INTO route_decisions(bot_id,at,mode,tier,score,reasons,pii,injection,would_use,sent_to,status,ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(botId, now(), mode, d.tier, d.score, JSON.stringify(d.reasons), JSON.stringify(d.pii), d.injection ? 1 : 0, pickModel(d, 'on'), sentTo, status, ms);
    if (Date.now() - lastPrune > 3600_000) {
      lastPrune = Date.now();
      db.prepare('DELETE FROM route_decisions WHERE at < ?').run(now() - KEEP_DAYS * 86400_000);
    }
  } catch (e: any) {
    console.warn(`[hq-router] could not record a decision: ${e?.message ?? e}`); // never stops the call
  }
}

/** What the router decided over the last `days`: per tier, flags, and per bot. For Settings and for the shadow week. */
export function routerReport(days = 7) {
  const since = now() - days * 86400_000;
  const rows = db.prepare('SELECT bot_id, tier, reasons, pii, injection, status FROM route_decisions WHERE at >= ?').all(since) as
    { bot_id: string; tier: string; reasons: string; pii: string; injection: number; status: number | null }[];
  const reasons: Record<string, number> = {};
  const bots: Record<string, { calls: number; easy: number }> = {};
  let easy = 0, pii = 0, injection = 0, failed = 0;
  for (const r of rows) {
    if (r.tier === 'easy') easy++;
    if (r.pii !== '[]') pii++;
    if (r.injection) injection++;
    if (r.status !== null && (r.status < 200 || r.status >= 300)) failed++;
    for (const why of JSON.parse(r.reasons) as string[]) { const k = why.split(':')[0]; reasons[k] = (reasons[k] ?? 0) + 1; }
    const b = (bots[r.bot_id] ??= { calls: 0, easy: 0 });
    b.calls++; if (r.tier === 'easy') b.easy++;
  }
  return {
    mode: routerMode(), days, calls: rows.length, easy, hard: rows.length - easy,
    easyShare: rows.length ? Math.round((easy / rows.length) * 1000) / 10 : 0,
    withPersonalData: pii, possibleInjections: injection, failed, reasons, bots,
    models: { easy: easyModel(), hard: hardModel(), shadow: shadowModel(), private: privateModel() || null },
  };
}

// ---------- the endpoint ----------

/** The provider entry a bot's config.yaml gets for hq-auto: Bot HQ's address and the bot's own token. */
export function hqAutoEntry(botId: string, token: string) {
  return {
    name: 'hq-auto (Bot HQ picks the model for each call)',
    api: `${env.mcpBaseUrl}/api/hq-router/${botId}/v1`,
    transport: 'chat_completions',
    default_model: HQ_AUTO,
    discover_models: false,
    context_length: 128000,
    key_cmd: `printf %s ${token}`,
    models: [HQ_AUTO],
  };
}

function botFor(c: Context, mcpToken: (botId: string) => string): string | null {
  const botId = c.req.param('botId') ?? '';
  const given = Buffer.from((c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(mcpToken(botId));
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return null;
  // Only the computer owner's bots: other accounts' bots use the free model and never reach 9Router.
  return db.prepare("SELECT 1 FROM bots b WHERE b.id=? AND b.user_id IN (SELECT user_id FROM bots WHERE engine='primary')").get(botId) ? botId : null;
}

const routerKey = () => { try { return fs.readFileSync(env.ninerouterKeyFile, 'utf8').trim(); } catch { return ''; } };

/** GET …/v1/models and POST …/v1/chat/completions, decided here and passed on to 9Router. */
export async function hqRouter(c: Context, mcpToken: (botId: string) => string): Promise<Response> {
  const mode = routerMode();
  if (mode === 'off') return c.json({ error: { message: 'hq-auto is turned off on this server (ROUTER_MODE=off).' } }, 404);
  const botId = botFor(c, mcpToken);
  if (!botId) return c.json({ error: { message: 'unauthorized' } }, 401);
  const rest = c.req.path.replace(/^.*\/v1\//, '');
  if (c.req.method === 'GET' && rest === 'models') return c.json({ object: 'list', data: [{ id: HQ_AUTO, object: 'model', owned_by: 'bot-hq' }] });
  if (c.req.method !== 'POST' || rest !== 'chat/completions') return c.json({ error: { message: 'not found' } }, 404);
  const key = routerKey();
  if (!env.ninerouterUrl || !key) return c.json({ error: { message: 'hq-auto needs 9Router on this server (NINEROUTER_URL and its client key).' } }, 503);

  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ error: { message: 'body must be JSON' } }, 400); }
  const started = Date.now();
  const d = classify(body);
  const model = pickModel(d, mode);
  const out = { ...body, model };
  // Only when the mode is on, and only when the bot did not set it itself.
  if (mode === 'on' && process.env.ROUTER_SET_REASONING === '1' && out.reasoning_effort === undefined) out.reasoning_effort = d.reasoning ? 'high' : 'low';

  const up = await fetch(`${env.ninerouterUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, accept: c.req.header('accept') ?? 'application/json' },
    body: JSON.stringify(out),
    signal: AbortSignal.timeout(15 * 60_000),
  }).catch((e) => e as Error);
  record(botId, d, mode, model, up instanceof Error ? null : up.status, Date.now() - started);
  if (up instanceof Error) return c.json({ error: { message: `9Router did not answer: ${up.message}` } }, 502);
  return new Response(up.body, {
    status: up.status,
    headers: { 'content-type': up.headers.get('content-type') ?? 'application/json', 'cache-control': 'no-store', 'x-hq-route': `${d.tier}; ${model}` },
  });
}
