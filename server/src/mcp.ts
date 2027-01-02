import { checkHermesStep } from './gate-hook.js';
import { heldAnswer } from './job-gate.js';
import { DURABLE_TOOLS, piDurableAllowed } from './pi-durable.js';
import crypto from 'node:crypto';
import { CHEAPER, savedKeys } from './provider-keys.js';
import { remoteRpc } from './macro-client.js';
import { Hono } from 'hono';
import { db } from './db.js';
import { getBotRow } from './store.js';
import { COMPOSIO_OFF, composioEnabled, composioTools } from './composio.js';
import { mcpToken, primaryBotId } from './engine.js';
import { assertAppAllowed } from './space-secrets.js';
import { claimToolRow, enqueueBotMessage, markSilent, noteToolOutcome, requestApproval, spanForTool, turnDepth } from './agent/loop.js';
import { audit, content } from './lib/telemetry.js';
import { NEEDS_COMPOSIO, RESEARCH_TOOL_NAMES, offeredTools, policyFor, runComposioTool, toolMap, type ToolCtx } from './agent/tools.js';
import { ownsComputer } from './computer-owner.js';
import { macroRpc } from './macro-client.js';
import { MAX_PROGRAM, macroProgramNeedsApproval } from './macro-guard.js';
import { macroEnabled, macroToolReads } from './macro.js';
import { listLibrarySkills, readLibrarySkill, SkillError } from './skill-library.js';
import { researchAllowed } from './research.js';
import { codeModeOn, noteInnerCall, RUN_CODE, runCode, runCodeTool, runForToken, splitTools, typesFor, type McpTool } from './codemode.js';

/**
 * The app's tools, served to the Hermes engines over MCP (streamable HTTP, JSON answers only).
 *
 *   POST /mcp/<botId>     one bot's engine; the bearer token is derived from the bot id
 *   POST /mcp/primary     the primary engine, whichever bot it is bound to (so that agent's config
 *                         can be written before the bot exists)
 *
 * Every call is stateless: the URL says which bot is calling. Besides the app's own tools the list
 * carries the user's Composio tools, so connected apps (and the approvals around them) work the
 * same for every engine.
 */

const DECLINED = 'The user declined this action. Do not retry it. Find another way, or tell the user what you could not do.';
const SKIPPED = 'Skipped: the user did not approve this (they sent a new message or did not answer in time). Do not retry unless they ask.';

const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];

interface CallResult { content: { type: 'text'; text: string }[]; isError?: boolean }
const text = (t: string, isError = false): CallResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

function sameToken(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Which bot a request is for, or null when the token does not fit the URL. `botId` is null for /mcp/primary before a bot is bound to it. */
function caller(slug: string, auth: string | undefined): { botId: string | null } | null {
  const given = (auth ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!given || !sameToken(given, mcpToken(slug))) return null;
  if (slug === 'primary') return { botId: primaryBotId() };
  return getBotRow(slug) ? { botId: slug } : null;
}

/** Every tool the bot could call, before Code Mode decides which ones it sees directly. */
async function allTools(botId: string | null): Promise<McpTool[]> {
  const bot = botId ? getBotRow(botId) : null;
  // The research tools spend this computer's credits: only accounts allowed to use them see them.
  const research = !!bot && researchAllowed(bot.user_id);
  const own = offeredTools().filter((t) => (research || !RESEARCH_TOOL_NAMES.has(t.name)) && (t.name !== 'ask_open_model' || !!bot?.central) && (t.name !== 'opensky_look' || (!!bot && ownsComputer(bot.user_id))) && (!DURABLE_TOOLS.has(t.name) || (!!bot?.pi_durable && piDurableAllowed(bot.user_id)))).map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters }));
  if (!bot) return own;
  const apps = (await composioTools(bot.user_id))
    .filter((t: any) => t?.type === 'function' && typeof t.name === 'string' && !toolMap.has(t.name))
    .map((t: any) => ({ name: t.name as string, description: String(t.description ?? ''), inputSchema: t.parameters ?? { type: 'object', properties: {} } }));
  return [...own, ...apps];
}

/** What tools/list shows: every tool, or (Code Mode) run_code plus the tools that must stay direct. */
async function listTools(botId: string | null): Promise<McpTool[]> {
  const tools = await allTools(botId);
  if (!codeModeOn(botId)) return tools;
  const { direct, scripted } = splitTools(tools);
  try {
    return [runCodeTool(await typesFor(scripted)), ...direct];
  } catch (e: any) {
    // Executor down: fall back to plain tools rather than leave the bot without any.
    console.warn('[codemode] types failed, listing plain tools:', e?.message ?? e);
    return tools;
  }
}

async function callTool(botId: string | null, rawName: string, args: any): Promise<CallResult> {
  const bot = botId ? getBotRow(botId) : null;
  if (!botId || !bot) return text('The team app has no bot for this agent yet. Ask the user to open the app once, then try again.', true);
  const userId: string = bot.user_id;
  const name = [...toolMap.keys()].find((k) => k.toLowerCase() === rawName.toLowerCase()) ?? rawName;
  const rowSeq = await claimToolRow(botId, name);
  if (name === RUN_CODE && codeModeOn(botId)) {
    const { scripted } = splitTools(await allTools(botId));
    const r = await runCode(botId, rowSeq, String(args?.code ?? ''), scripted);
    noteToolOutcome(botId, rowSeq, { status: r.isError ? 'error' : 'done', summary: r.summary });
    return text(r.output, r.isError);
  }
  if (name === RUN_CODE) return text('Code Mode is off for this agent: call the tools directly.', true);
  return runTool(botId, userId, name, args, rowSeq, false);
}

/**
 * Run one tool for a bot. `inner` = called from a Code Mode script: there is no row of its own
 * (the run_code row sums the calls up) and nothing may wait on the user's approval mid-script.
 */
async function runTool(botId: string, userId: string, name: string, args: any, rowSeq: number | null, inner: boolean): Promise<CallResult> {
  const r = await runToolUnaudited(botId, userId, name, args, rowSeq, inner);
  // Calls inside a turn started here are audited when the turn sees their result (agent/loop.ts). These are the
  // ones it never sees: Code Mode's inner calls, and calls from the engine's other sessions (iMessage, Telegram, cron).
  if (inner || rowSeq === null) {
    const res: any = r;
    audit({
      userId, botId, actor: `bot:${botId}`, action: 'tool.call', target: name,
      outcome: res?.isError ? 'error' : 'done',
      detail: { via: inner ? 'codemode' : 'mcp', args: content(args) },
      span: spanForTool(botId, rowSeq),
    });
  }
  return r;
}

async function runToolUnaudited(botId: string, userId: string, name: string, args: any, rowSeq: number | null, inner: boolean): Promise<CallResult> {
  const ctx: ToolCtx = { userId, botId, enqueueBotMessage, depth: turnDepth(botId) };
  try {
    const held = await heldAnswer(botId);
    if (held) { noteToolOutcome(botId, rowSeq, { status: 'denied', summary: 'Held at the gate' }); return text(held); }
    const own = toolMap.get(name);
    // Not offered without COMPOSIO_API_KEY (DATA_DIR only); a call made anyway gets the reason, not a crash.
    if (own && NEEDS_COMPOSIO.has(name) && !composioEnabled()) return text(COMPOSIO_OFF, true);
    const pol = policyFor(userId, name, args);
    if (pol.decision === 'block') {
      noteToolOutcome(botId, rowSeq, { status: 'denied', summary: 'Not allowed' });
      audit({ userId, botId, actor: 'system', action: 'tool.blocked', target: name, outcome: 'denied', detail: { policy: pol.key, args: content(args) }, span: spanForTool(botId, rowSeq) });
      return text(DECLINED);
    }
    if (pol.decision === 'ask' && inner) {
      return text(`This action needs the user's approval (${pol.title}). Make this ${name} call as a normal tool call, not from run_code.`, true);
    }
    if (pol.decision === 'ask') {
      const answer = await requestApproval({ userId, botId }, pol, args, rowSeq);
      if (answer !== 'allow') return text(answer === 'deny' ? DECLINED : SKIPPED);
    }
    if (own) {
      const r = await own.impl(args, ctx);
      if (r.endTurn) markSilent(botId);
      noteToolOutcome(botId, rowSeq, { status: 'done', summary: r.summary });
      return text(r.output);
    }
    // A workspace may be closed to some apps (space-secrets.ts): refuse before the app is touched.
    try { assertAppAllowed(botId, pol.toolkit ?? pol.key.split('_')[0]); }
    catch (e: any) { return text(`Not allowed: ${e?.message ?? e}`, true); }
    const r = await runComposioTool(ctx, name, args);
    noteToolOutcome(botId, rowSeq, { status: r.summary === 'failed' ? 'error' : 'done', summary: r.summary === 'failed' ? 'Failed' : undefined });
    return text(r.output);
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    noteToolOutcome(botId, rowSeq, { status: 'error', summary: msg.slice(0, 200) });
    return text(`Tool error: ${msg}`, true);
  }
}

const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

/** skill://<source>/<path> for a library skill id <source>:<path>, and back. */
export const skillUri = (skillId: string) => `skill://${skillId.replace(':', '/')}`;
export function skillIdFor(uri: string): string | null {
  const m = /^skill:\/\/([a-z][a-z0-9-]{1,23})\/(.+)$/.exec(uri);
  return m ? `${m[1]}:${m[2]}` : null;
}
function skillResources() {
  return listLibrarySkills().map((s) => ({ uri: skillUri(s.id), name: s.id, title: s.name, description: s.description || undefined, mimeType: 'text/markdown' }));
}

/** Answer one JSON-RPC message; null for notifications (they get no answer). */
async function handle(msg: any, botId: string | null): Promise<object | null> {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    // A response to something we never asked; nothing to do with it.
    if (msg && typeof msg === 'object' && ('result' in msg || 'error' in msg)) return null;
    return rpcError(msg?.id, -32600, 'Invalid request');
  }
  const { id, method, params } = msg;
  if (id === undefined || id === null) return null;
  switch (method) {
    case 'initialize': {
      const asked = String(params?.protocolVersion ?? '');
      return {
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
          serverInfo: { name: 'hq', title: 'Team app', version: '1.0.0' },
          instructions: 'Tools of the team app: connected apps, files for the user, tasks, routines, other agents on the team. Skills (ready-made instructions for common jobs) are listed by skills_list and loaded by skill_read, and are also resources at skill://<source>/<path>.',
        },
      };
    }
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: await listTools(botId) } };
    case 'tools/call': {
      const name = params?.name;
      if (typeof name !== 'string' || !name) return rpcError(id, -32602, 'Missing tool name');
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      return { jsonrpc: '2.0', id, result: await callTool(botId, name, args) };
    }
    case 'resources/list':
      return { jsonrpc: '2.0', id, result: { resources: skillResources() } };
    case 'resources/templates/list':
      return { jsonrpc: '2.0', id, result: { resourceTemplates: [{ uriTemplate: 'skill://{source}/{+path}', name: 'skill', title: 'A skill', description: 'The instructions of one skill. source is zo, hermes, anthropic or the name of a skill pack.', mimeType: 'text/markdown' }] } };
    case 'resources/read': {
      const uri = String(params?.uri ?? '');
      const skillId = skillIdFor(uri);
      if (!skillId) return rpcError(id, -32002, `Resource not found: ${uri.slice(0, 120)}`);
      try {
        // The whole skill: SKILL.md files over 256 KiB are never listed, so that already bounds it.
        const sk = readLibrarySkill(skillId, undefined, Infinity);
        const text = `---\nname: ${sk.name}\ndescription: ${JSON.stringify(sk.description)}\n---\n\n${sk.body}`;
        return { jsonrpc: '2.0', id, result: { contents: [{ uri, mimeType: 'text/markdown', text }] } };
      } catch (e) {
        // Unknown, or unreadable / removed since it was listed: either way it is not there to read.
        if (!(e instanceof SkillError)) console.warn('[mcp] skill read failed', skillId, (e as Error)?.message ?? e);
        return rpcError(id, -32002, `Resource not found: ${uri.slice(0, 120)}`);
      }
    }
    case 'prompts/list':
      return { jsonrpc: '2.0', id, result: { prompts: [] } };
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

export const mcpApi = new Hono();

/**
 * One Macro tool call from a bot. Reading goes straight through; a program that changes or sends something (or that
 * can't be shown to only read) waits for the user, unless they chose "Always allow" for it.
 */
async function callMacro(botId: string | null, name: string, args: any): Promise<object> {
  const bot = botId ? getBotRow(botId) : null;
  if (!botId || !bot) return text('The team app has no bot for this agent yet. Ask the user to open the app once, then try again.', true);
  const userId: string = bot.user_id;
  const rowSeq = await claimToolRow(botId, name);
  try {
    const held = await heldAnswer(botId);
    if (held) { noteToolOutcome(botId, rowSeq, { status: 'denied', summary: 'Held at the gate' }); return text(held); }
    if (!macroToolReads(name)) {
      const program = name === 'ExecuteCode';
      const key = program ? 'MACRO_EXECUTE_CODE' : `MACRO_${name}`;
      const mode = (db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, key) as any)?.mode;
      if (mode === 'blocked') {
        noteToolOutcome(botId, rowSeq, { status: 'denied', summary: 'Not allowed' });
        return text(DECLINED);
      }
      const why = program ? macroProgramNeedsApproval(args.source) : 'Bot HQ does not know this Macro tool';
      if (why && mode !== 'always_allow') {
        // An approval covers what the card shows, so a call too long to show in full is not offered.
        const full = program ? String(args.source ?? '') : JSON.stringify(args, null, 2);
        if (full.length > MAX_PROGRAM) {
          noteToolOutcome(botId, rowSeq, { status: 'error', summary: 'Too long to review' });
          return text('That call is too long to be reviewed. Split it into shorter ones.', true);
        }
        const shown = { program: full, why };
        const answer = await requestApproval({ userId, botId }, { key, title: program ? 'Macro: run a program that changes or sends' : `Macro: use ${name}` }, shown, rowSeq);
        if (answer !== 'allow') return text(answer === 'deny' ? DECLINED : SKIPPED);
      }
    }
    // Exactly the arguments that were checked.
    const result = await macroRpc('tools/call', { name, arguments: args });
    noteToolOutcome(botId, rowSeq, { status: !result || result.isError ? 'error' : 'done' });
    return result ?? text('Macro gave no answer.', true);
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    noteToolOutcome(botId, rowSeq, { status: 'error', summary: msg.slice(0, 200) });
    return text(`Macro error: ${msg}`, true);
  }
}

/** Answer one JSON-RPC message of the Macro pass-through; null for notifications. */
async function handleMacro(msg: any, botId: string | null): Promise<object | null> {
  // The handshake and pings are the same as for the app's own tools.
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || msg.id === undefined || msg.id === null) return handle(msg, botId);
  const { id, method, params } = msg;
  if (method === 'initialize') {
    const asked = String(params?.protocolVersion ?? '');
    return { jsonrpc: '2.0', id, result: { protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'macro', title: 'Macro', version: '1.0.0' } } };
  }
  if (method === 'ping') return handle(msg, botId);
  if (method === 'tools/list') {
    try { return { jsonrpc: '2.0', id, result: { tools: (await macroRpc('tools/list', {}))?.tools ?? [] } }; }
    catch (e: any) { return rpcError(id, -32603, String(e?.message ?? e)); }
  }
  if (method === 'tools/call') {
    const name = params?.name;
    if (typeof name !== 'string' || !name) return rpcError(id, -32602, 'Missing tool name');
    const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    return { jsonrpc: '2.0', id, result: await callMacro(botId, name, args) };
  }
  return rpcError(id, -32601, `Method not found: ${method}`);
}

const cheaperUrl = () => process.env.CHEAPER_INFERENCE_MCP_URL || 'https://api.cheaperinference.com/mcp';

/**
 * Cheaper Inference tools that only look things up. Its others can spend the wallet, change settings or open pull
 * requests, so "Always allow" is honoured only for these; anything else, new tools included, asks every time.
 */
const CHEAPER_LOOKUPS = /^(get_\w+|list_\w+|prompt_studio_(check_prompt|get_\w+|list_\w+)|repos_(get_connections|read_file))$/;

/** One Cheaper Inference tool call. */
async function callCheaper(botId: string | null, name: string, args: any, key: string): Promise<object> {
  const bot = botId ? getBotRow(botId) : null;
  if (!botId || !bot) return text('The team app has no bot for this agent yet. Ask the user to open the app once, then try again.', true);
  const userId: string = bot.user_id;
  const rowSeq = await claimToolRow(botId, name);
  try {
    const held = await heldAnswer(botId);
    if (held) { noteToolOutcome(botId, rowSeq, { status: 'denied', summary: 'Held at the gate' }); return text(held); }
    const policy = `CHEAPER_${name}`;
    const mode = (db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, policy) as any)?.mode;
    if (mode === 'blocked') {
      noteToolOutcome(botId, rowSeq, { status: 'denied', summary: 'Not allowed' });
      return text(DECLINED);
    }
    const lookup = CHEAPER_LOOKUPS.test(name);
    if (!lookup || mode !== 'always_allow') {
      const full = JSON.stringify(args, null, 2);
      if (full.length > MAX_PROGRAM) {
        noteToolOutcome(botId, rowSeq, { status: 'error', summary: 'Too long to review' });
        return text('That call is too long to be reviewed. Split it into shorter ones.', true);
      }
      const answer = await requestApproval({ userId, botId }, { key: policy, title: `Cheaper Inference: use ${name}` }, { program: full, why: lookup ? undefined : 'it can spend your wallet or change things, so it asks every time' }, rowSeq);
      if (answer !== 'allow') return text(answer === 'deny' ? DECLINED : SKIPPED);
    }
    const result = await remoteRpc(cheaperUrl(), key, 'tools/call', { name, arguments: args });
    noteToolOutcome(botId, rowSeq, { status: !result || result.isError ? 'error' : 'done' });
    return result ?? text('Cheaper Inference gave no answer.', true);
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    noteToolOutcome(botId, rowSeq, { status: 'error', summary: msg.slice(0, 200) });
    return text(`Cheaper Inference error: ${msg}`, true);
  }
}

mcpApi.post(`/:bot/${CHEAPER}`, async (c) => {
  const who = caller(c.req.param('bot'), c.req.header('authorization'));
  if (!who) return c.json(rpcError(null, -32001, 'Unauthorized'), 401);
  const key = savedKeys()[CHEAPER];
  if (!key) return c.json(rpcError(null, -32000, 'Cheaper Inference has no saved key.'), 503);
  let msg: any;
  try { msg = await c.req.json(); } catch { return c.json(rpcError(null, -32700, 'Parse error'), 400); }
  if (!msg || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return c.json(rpcError(null, -32600, 'Invalid request'), 400);
  if (msg.id === undefined || msg.id === null) return c.body(null, 202);
  const { id, method, params } = msg;
  if (method === 'initialize') {
    const asked = String(params?.protocolVersion ?? '');
    return c.json({ jsonrpc: '2.0', id, result: { protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: CHEAPER, title: 'Cheaper Inference', version: '1.0.0' } } });
  }
  if (method === 'ping') return c.json({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list') {
    try { return c.json({ jsonrpc: '2.0', id, result: { tools: (await remoteRpc(cheaperUrl(), key, 'tools/list', {}))?.tools ?? [] } }); }
    catch (e: any) { return c.json(rpcError(id, -32603, String(e?.message ?? e))); }
  }
  if (method === 'tools/call') {
    const name = params?.name;
    if (typeof name !== 'string' || !/^[\w.-]{1,100}$/.test(name)) return c.json(rpcError(id, -32602, 'Missing tool name'));
    const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    return c.json({ jsonrpc: '2.0', id, result: await callCheaper(who.botId, name, args, key) });
  }
  return c.json(rpcError(id, -32601, `Method not found: ${method}`));
});
mcpApi.all(`/:bot/${CHEAPER}`, (c) => c.body(null, 405, { Allow: 'POST' }));

mcpApi.post('/:bot/macro', async (c) => {
  const who = caller(c.req.param('bot'), c.req.header('authorization'));
  if (!who) return c.json(rpcError(null, -32001, 'Unauthorized'), 401);
  if (!macroEnabled()) return c.json(rpcError(null, -32601, 'Macro is not set up on this server.'), 404);
  let body: any;
  try { body = await c.req.json(); } catch { return c.json(rpcError(null, -32700, 'Parse error'), 400); }
  if (Array.isArray(body)) {
    const answers = (await Promise.all(body.map((m) => handleMacro(m, who.botId)))).filter(Boolean);
    return answers.length ? c.json(answers) : c.body(null, 202);
  }
  const answer = await handleMacro(body, who.botId);
  return answer ? c.json(answer) : c.body(null, 202);
});
mcpApi.all('/:bot/macro', (c) => c.body(null, 405, { Allow: 'POST' }));

/** Hermes' own commands and file writes, asked about by its hook before each one (gate-hook.ts). */
mcpApi.post('/:bot/gate', async (c) => {
  const who = caller(c.req.param('bot'), c.req.header('authorization'));
  if (!who) return c.json({ error: 'Unauthorized' }, 401);
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ error: 'Bad JSON' }, 400); }
  return c.json(who.botId ? await checkHermesStep(who.botId, body) : {});
});

mcpApi.post('/:bot', async (c) => {
  const who = caller(c.req.param('bot'), c.req.header('authorization'));
  if (!who) return c.json(rpcError(null, -32001, 'Unauthorized'), 401);
  let body: any;
  try { body = await c.req.json(); } catch { return c.json(rpcError(null, -32700, 'Parse error'), 400); }
  if (Array.isArray(body)) {
    const answers = (await Promise.all(body.map((m) => handle(m, who.botId)))).filter(Boolean);
    return answers.length ? c.json(answers) : c.body(null, 202);
  }
  const answer = await handle(body, who.botId);
  return answer ? c.json(answer) : c.body(null, 202);
});

/**
 * A tool call from inside a Code Mode script (the codemode/ Worker calls this). The bearer is the
 * short-lived run token minted for that script, never the bot's MCP token.
 */
mcpApi.post('/:bot/inner', async (c) => {
  const botId = c.req.param('bot');
  const token = (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  const run = token ? runForToken(botId, token) : null;
  if (!run) return c.json({ error: 'Unauthorized' }, 401);
  const bot = getBotRow(botId);
  if (!bot) return c.json({ error: 'No such bot' }, 404);
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ error: 'Bad JSON' }, 400); }
  const name = typeof body?.name === 'string' ? body.name : '';
  if (!run.allowed.has(name)) return c.json({ error: `No tool named ${name || '(none)'} is available to scripts.` }, 400);
  noteInnerCall(run.runId, name);
  const args = body?.args && typeof body.args === 'object' ? body.args : {};
  const r = await runTool(botId, bot.user_id, name, args, null, true);
  return c.json({ output: r.content.map((p) => p.text).join('\n'), isError: !!r.isError });
});

// No server-to-client stream and no sessions to end.
mcpApi.all('/:bot', (c) => c.body(null, 405, { Allow: 'POST' }));
