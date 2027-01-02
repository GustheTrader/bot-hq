import { Hono } from 'hono';
import { db, now } from './db.js';
import './db-config.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { env } from './env.js';
import { describeProfile } from './profile.js';
import { emitBot, getBotRow, listRoutines, listTasks } from './store.js';
import { computerState, ensureComputer, readyScreen, resetBotScreen } from './computer.js';
import { box, boxFor } from './box.js';
import { clientBoxError, perAccountBoxes } from './boxes.js';
import { activeSkillIds, MAX_ACTIVE_SKILLS, setSkillActive } from './bot-skills.js';
import { SkillError } from './skill-library.js';
import { snapshotSkill } from './skill-versions.js';
import { orgo } from './orgo.js';
import { agent37 } from './agent37.js';
import { LibraryWriteError, libraryName, saveToLibrary } from './library-files.js';
import { openTerminal } from './desk.js';
import { engineHome, engineInfo, engineKind, engineSandboxed, forgetEngineOptions, restartEngine, stopOwnScreen } from './engine.js';
import { listMemories } from './engine-memory.js';
import { cancelClaudeLogin, finishClaudeLogin, startClaudeLogin } from './engine-login.js';
import { idleConfig, viewerCount } from './idle.js';
import { listSubscriptions } from './subscriptions.js';
import { ownsComputer as workspaceOwnsComputer } from './computer-owner.js';
import { HQ_FREE } from './free-llm.js';
import { GROK_PROVIDER } from './grok-central.js';
import { cloudflareStatus, isCloudflareTest, testCloudflare } from './cloudflare-ai.js';
import { allowDrawing } from './routes-avatars.js';
import { sandboxUid } from './sandbox.js';
import { KEY_PROVIDERS, KeyError, cleanKey, keyProvider, savedKeys } from './provider-keys.js';
import { setProviderKey } from './provider-apply.js';
import { routerReport } from './model-router.js';
import { addRouterKey, isRouterFeature, removeRouterKey, ROUTER_EXCLUDED, ROUTER_FEATURES, ROUTER_MODELS, ROUTER_PROVIDERS, routerStatus, RouterUserError, setRouterFeature, testModel } from './ninerouter.js';
import { HARNESSES, harnessHidden, harnessInstalled, harnessRefusalFor, harnessSwitchRefusal, visibleHarnesses, harnessModels, isHarnessId, stopHarness } from './harness.js';
import { DEFAULT_OLLAMA_MODEL, OLLAMA_PROVIDER, defaultHarnessModelFor } from './ollama-models.js';
import { hasKey } from './account-keys.js';
import { interrupt } from './agent/loop.js';
import { checkBot } from './engine-check.js';
import type { LibraryFile, Skill } from './types.js';

/**
 * Bot settings, skills, library, computer controls and memory maintenance.
 * Mounted next to routes.ts in index.ts; every path here needs a signed-in user.
 */
export const configApi = new Hono<AuthVars>();

for (const p of ['/bots/*', '/skills/*', '/computer/*']) configApi.use(p, requireUser);

const ownBot = (userId: string, id: string) => {
  const b = getBotRow(id);
  return b && b.user_id === userId ? b : null;
};

const toSkill = (s: any): Skill => ({ id: s.id, botId: s.bot_id, name: s.name, description: s.description ?? '', body: s.body, createdAt: s.created_at, updatedAt: s.updated_at ?? s.created_at });
const listSkills = (botId: string) => (db.prepare('SELECT * FROM skills WHERE bot_id=? ORDER BY created_at ASC').all(botId) as any[]).map(toSkill);

// ---------- settings bundle ----------

configApi.get('/bots/:id/settings', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  return c.json({
    memories: listMemories(b.id),
    skills: listSkills(b.id),
    routines: listRoutines(b.id),
    tasks: listTasks(b.id),
    // The agent keeps its own memory and trims its own context; there is nothing for the app to maintain.
    memory: { lastConsolidatedAt: null, historyChars: 0, compactAtChars: 0, lastCompaction: null },
  });
});

// ---------- library skills turned on per bot (Settings → Skills) ----------

configApi.get('/bots/:id/library-skills', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ active: activeSkillIds(b.id), max: MAX_ACTIVE_SKILLS }) : c.json({ error: 'not found' }, 404);
});

// The id goes in the body: Hermes ids carry a slash (`hermes:category/name`).
configApi.post('/bots/:id/library-skills', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b || b.kind === 'team') return c.json({ error: 'not found' }, 404);
  const body: unknown = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'expected { skillId, on }' }, 400);
  const { skillId, on } = body as { skillId?: unknown; on?: unknown };
  if (typeof on !== 'boolean') return c.json({ error: 'on must be true or false' }, 400);
  try {
    const active = setSkillActive(b.id, skillId, on);
    return c.json({ active, max: MAX_ACTIVE_SKILLS });
  } catch (e: any) {
    if (e instanceof SkillError) return c.json({ error: e.message }, e.status);
    throw e;
  }
});

// ---------- skills ----------

function cleanSkill(p: any, partial = false): { name?: string; description?: string; body?: string } | string {
  const out: { name?: string; description?: string; body?: string } = {};
  if (p.name !== undefined || !partial) {
    const name = String(p.name ?? '').trim();
    if (!name) return 'Give the skill a name';
    out.name = name.slice(0, 80);
  }
  if (p.body !== undefined || !partial) {
    const body = String(p.body ?? '').trim();
    if (!body) return 'Write the steps for this skill';
    out.body = body.slice(0, 20_000);
  }
  if (p.description !== undefined) out.description = String(p.description).trim().slice(0, 300);
  return out;
}

configApi.get('/bots/:id/skills', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ skills: listSkills(b.id) }) : c.json({ error: 'not found' }, 404);
});

configApi.post('/bots/:id/skills', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const s = cleanSkill(await c.req.json().catch(() => ({})));
  if (typeof s === 'string') return c.json({ error: s }, 400);
  const id = newId('skl');
  db.prepare('INSERT INTO skills(id,bot_id,name,body,description,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(id, b.id, s.name, s.body, s.description ?? '', now(), now());
  snapshotSkill(c.get('user').id, 'bot', { id, name: String(s.name), body: String(s.body) }, 'created');
  return c.json({ skill: toSkill(db.prepare('SELECT * FROM skills WHERE id=?').get(id)) });
});

const ownSkill = (userId: string, id: string) =>
  db.prepare('SELECT s.* FROM skills s JOIN bots b ON b.id=s.bot_id WHERE s.id=? AND b.user_id=?').get(id, userId) as any;

configApi.patch('/skills/:id', async (c) => {
  const cur = ownSkill(c.get('user').id, c.req.param('id'));
  if (!cur) return c.json({ error: 'not found' }, 404);
  const s = cleanSkill(await c.req.json().catch(() => ({})), true);
  if (typeof s === 'string') return c.json({ error: s }, 400);
  db.prepare('UPDATE skills SET name=?, body=?, description=?, updated_at=? WHERE id=?').run(s.name ?? cur.name, s.body ?? cur.body, s.description ?? cur.description ?? '', now(), cur.id);
  const saved = db.prepare('SELECT * FROM skills WHERE id=?').get(cur.id) as any;
  snapshotSkill(c.get('user').id, 'bot', { id: saved.id, name: saved.name, body: saved.body }, 'saved');
  return c.json({ skill: toSkill(saved) });
});

configApi.delete('/skills/:id', (c) => {
  const cur = ownSkill(c.get('user').id, c.req.param('id'));
  if (!cur) return c.json({ error: 'not found' }, 404);
  db.prepare('DELETE FROM skills WHERE id=?').run(cur.id);
  return c.json({ ok: true });
});

// ---------- memory maintenance (now the agent's own job; kept so older clients get an answer) ----------

configApi.post('/bots/:id/memories/consolidate', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  return c.json({ added: [], skipped: 0, considered: 0 });
});

configApi.post('/bots/:id/compact', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  return c.json({ itemsBefore: 0, itemsAfter: 0, compacted: false });
});

// ---------- the agent behind a bot: model, sign-in, restart ----------

configApi.get('/bots/:id/engine', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  return c.json({ engine: await engineInfo(b.id) });
});

/** Which model this bot's turns ask for. Empty values go back to the agent's own default. */
/** The agent programs a bot can run on, and whether each is installed on the computer. */
configApi.get('/harnesses', requireUser, (c) => c.json({ harnesses: visibleHarnesses().map((h) => ({ id: h.id, name: h.name, subscription: h.subscription, installed: box.local && harnessInstalled(h) })) }));

configApi.patch('/bots/:id/harness', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const p = (await c.req.json<{ harness?: string; model?: string | null } | null>().catch(() => null)) ?? {};
  const harness = p.harness ?? b.harness ?? 'hermes';
  if (!isHarnessId(harness)) return c.json({ error: 'unknown harness' }, 400);
  const def = HARNESSES.find((h) => h.id === harness)!;
  const refusal = harnessSwitchRefusal(b.harness ?? 'hermes', harness) ?? harnessRefusalFor(b.user_id, harness);
  if (refusal) return c.json({ error: refusal }, 409);
  if (!box.local || !harnessInstalled(def)) return c.json({ error: `${def.name} is not installed on the computer.` }, 409);
  const switching = harness !== (b.harness ?? 'hermes');
  // A model belongs to its harness: switching starts from the new one's default unless a model comes with it.
  const canOllama = workspaceOwnsComputer(b.user_id) || hasKey(b.user_id, 'ollama-cloud');
  const model = p.model !== undefined ? (typeof p.model === 'string' && p.model.trim() ? p.model.trim().slice(0, 160) : null) : switching ? defaultHarnessModelFor(harness, canOllama) : b.harness_model ?? null;
  if (harness === 'hermes') {
    // Hermes uses provider/model. Restore the account default when those fields were cleared for an ACP harness.
    const owner = workspaceOwnsComputer(b.user_id);
    // Restore the account default only when the Hermes provider was also cleared. A saved
    // provider with no model keeps that provider's own default.
    const provider = b.provider ?? (owner ? OLLAMA_PROVIDER : env.freeProvider);
    const hermesModel = b.model ?? (b.provider ? null : owner ? DEFAULT_OLLAMA_MODEL : env.freeModel);
    db.prepare('UPDATE bots SET harness=?, harness_model=?, provider=?, model=?, updated_at=? WHERE id=?').run(harness, model, provider, hermesModel, now(), b.id);
  } else {
    // ACP harnesses do not use Hermes provider/model. Clear them so Gemini and the others are not shown as Ollama.
    db.prepare('UPDATE bots SET harness=?, harness_model=?, provider=NULL, model=NULL, updated_at=? WHERE id=?').run(harness, model, now(), b.id);
  }
  if (switching || model !== (b.harness_model ?? null)) {
    interrupt(b.id); // a running turn ends as stopped, not as a crash of the old program
    stopHarness(b.id); // Ollama and native models use different process env and endpoints
  }
  emitBot(b.id);
  return c.json({ ok: true, harness, model });
});

/** The models a harness offers this account's Bots: the computer's plans for its owner, the account's own otherwise (harness.ts harnessModels). */
configApi.get('/harnesses/:id/models', requireUser, async (c) => {
  const id = c.req.param('id');
  if (!isHarnessId(id) || id === 'hermes') return c.json({ error: 'unknown harness' }, 400);
  if (!box.local) return c.json({ models: [], current: null });
  try { return c.json(await harnessModels(id, c.get('user').id)); }
  catch (e: any) { return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502); }
});

configApi.patch('/bots/:id/engine', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const p = await c.req.json<{ provider?: string | null; model?: string | null }>().catch(() => ({} as { provider?: string | null; model?: string | null }));
  const clean = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : null);
  const provider = p.provider !== undefined ? clean(p.provider) : b.provider ?? null;
  // Another account's bots use the free model through Bot HQ (free-llm.ts): no other provider is open to them.
  if (p.provider !== undefined && provider && provider !== HQ_FREE && env.freeProvider === HQ_FREE && !workspaceOwnsComputer(b.user_id) && !(b.central && provider === GROK_PROVIDER)) {
    return c.json({ error: 'Bots of this account use the free model.' }, 409);
  }
  // A model belongs to its provider: a new provider without a model of its own goes to that provider's default.
  const model = p.model !== undefined ? clean(p.model) : provider !== (b.provider ?? null) ? (provider === OLLAMA_PROVIDER ? DEFAULT_OLLAMA_MODEL : null) : b.model ?? null;
  db.prepare('UPDATE bots SET provider=?, model=?, updated_at=? WHERE id=?').run(provider, model, now(), b.id);
  emitBot(b.id);
  return c.json({ engine: await engineInfo(b.id) });
});

/** Send one short real turn through the bot's harness, provider and model as saved now. */
configApi.post('/bots/:id/engine/check', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  return c.json({ check: await checkBot(b.id) });
});

/**
 * Sign in to a model provider (a Claude, ChatGPT or Grok subscription, or an API key). Hermes does
 * the sign-in itself; we open its command in a terminal on the bot's screen, where the user
 * finishes it through the live view.
 */
configApi.post('/bots/:id/engine/login', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const home = engineHome(b.id);
  if (!home) return c.json({ error: 'This bot has no agent.' }, 409);
  // The agent's files are on the machine this server runs on; a terminal on another machine cannot reach them.
  if (!box.local) return c.json({ error: 'Sign-in opens a terminal on the computer. It works once the app runs on that computer.' }, 409);
  const { provider } = await c.req.json<{ provider?: string }>().catch(() => ({} as { provider?: string }));
  if (provider !== undefined && !/^[a-z0-9][a-z0-9._-]{0,40}$/.test(provider)) return c.json({ error: 'bad provider' }, 400);
  const hermes = `HERMES_HOME=${box.quote(home)} ${box.quote(env.hermesBin)}`;
  // Claude subscriptions sign in with OAuth; without the flag Hermes asks for an API key.
  const cmd = !provider ? `${hermes} model` : `${hermes} auth add ${provider}${provider === 'anthropic' ? ' --type oauth' : ''}`;
  try {
    const s = await readyScreen(user.id, b.id);
    await openTerminal(s.screenId, cmd, provider ? `Sign in: ${provider}` : 'Choose a model');
    forgetEngineOptions(b.id);
    return c.json({ ok: true });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
  }
});

/**
 * Claude subscription sign-in from the web app itself: the first call returns the link to open, the
 * second takes the code that page shows. Claude Code's login is adopted by Hermes, so one sign-in
 * covers both harnesses (see engine-login.ts).
 */
configApi.post('/bots/:id/engine/claude-login', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const home = engineHome(b.id);
  if (!home) return c.json({ error: 'This bot has no agent.' }, 409);
  if (!box.local) return c.json({ error: 'Sign-in runs on the computer. It works once the app runs on that computer.' }, 409);
  try {
    return c.json({ url: await startClaudeLogin(b.id, home) });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
  }
});

configApi.post('/bots/:id/engine/claude-login/finish', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const { code } = (await c.req.json<{ code?: string } | null>().catch(() => null)) ?? {};
  try {
    await finishClaudeLogin(b.id, String(code ?? ''));
    forgetEngineOptions(b.id);
    return c.json({ engine: await engineInfo(b.id) });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 400);
  }
});

configApi.delete('/bots/:id/engine/claude-login', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  cancelClaudeLogin(b.id);
  return c.json({ ok: true });
});

configApi.post('/bots/:id/engine/restart', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  // The primary agent serves more than this app (its messaging runs through the same process), so it is never restarted from here.
  if (engineKind(b.id) !== 'managed') return c.json({ error: `${b.name} runs on the computer's own agent, which this app does not restart.` }, 409);
  try {
    await restartEngine(b.id);
    forgetEngineOptions(b.id);
    return c.json({ engine: await engineInfo(b.id) });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
  }
});

/** Stop the private screen Hermes runs for this agent, so its computer work comes back to the screen shown here. */
configApi.post('/bots/:id/engine/screen/stop', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  try {
    await stopOwnScreen(b.id);
    return c.json({ engine: await engineInfo(b.id) });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 409);
  }
});

/** The user gives the screen back after taking control; the bot is told on its next turn. */
configApi.post('/bots/:id/handback', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  db.prepare('UPDATE bots SET handback_at=? WHERE id=?').run(now(), b.id);
  return c.json({ ok: true });
});

// ---------- library: files under <library>/<botId> on the bot's computer (see profile.boxPaths) ----------

const LIB_ROOT = env.onBox.files;

function safeRel(p: string | undefined): string | null {
  const rel = (p ?? '').replace(/^\/+|\/+$/g, '');
  if (!rel) return '';
  if (rel.split('/').some((s) => !s || s === '.' || s === '..') || /[\0\n\r]/.test(rel)) return null;
  return rel;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Parse `ls -la --time-style=+%s` output. */
export function parseLs(out: string): LibraryFile[] {
  const files: LibraryFile[] = [];
  for (const line of out.split('\n')) {
    const m = line.match(/^([-dlcbps])\S*\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    let name = m[4];
    if (m[1] === 'l') name = name.replace(/ -> .*$/, '');
    if (name === '.' || name === '..') continue;
    files.push({ name, size: Number(m[2]), modifiedAt: Number(m[3]) * 1000, isDir: m[1] === 'd' });
  }
  return files.sort((a, b) => Number(b.isDir) - Number(a.isDir) || b.modifiedAt - a.modifiedAt);
}

configApi.get('/bots/:id/files', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const rel = safeRel(c.req.query('path'));
  if (rel === null) return c.json({ error: 'bad path' }, 400);
  try {
    // An account's own box is made (or woken) when its Library is first opened; the shared computer is only read awake.
    if (perAccountBoxes()) await ensureComputer(user.id);
    else if (!box.local && computerState(user.id).status !== 'running') return c.json({ status: 'asleep', path: rel, files: [] });
    const dir = `${LIB_ROOT}/${b.id}${rel ? `/${rel}` : ''}`;
    const r = await boxFor(user.id).bash(`mkdir -p ${shq(`${LIB_ROOT}/${b.id}`)} && ls -la --time-style=+%s ${shq(dir)} 2>&1`, 30);
    if (r.exit_code !== 0) return c.json({ status: 'error', path: rel, files: [], error: (r.output ?? '').slice(0, 300) });
    return c.json({ status: 'ok', path: rel, files: parseLs(r.output ?? '') });
  } catch (e: any) {
    return c.json({ status: 'error', path: rel, files: [], error: clientBoxError(e, 'that') });
  }
});

configApi.post('/bots/:id/files/download', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const { path } = await c.req.json<{ path: string }>().catch(() => ({ path: '' }));
  const rel = safeRel(path);
  if (!rel) return c.json({ error: 'bad path' }, 400);
  // On the computer itself the file is on our own disk: serve it directly.
  // On the computer itself the file is on our own disk, and Agent37 has no export link: both are served by Bot HQ.
  if (box.local || env.computerProvider === 'agent37') return c.json({ url: `/api/bots/${b.id}/files/raw?path=${encodeURIComponent(rel)}` });
  try {
    if (!env.orgoComputerId) return c.json({ error: 'computer unavailable' }, 409);
    const r: any = await orgo.exportFile(env.orgoComputerId, `${LIB_ROOT}/${b.id}/${rel}`);
    const url = r?.url ?? r?.file?.url ?? r?.download_url;
    if (!url) return c.json({ error: 'export returned no link' }, 502);
    return c.json({ url });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
  }
});

/** A file name safe to save in a Library: its last part only, no control characters, no leading dots. */
/** A file name safe to save (see library-files.ts). */
export const uploadName = libraryName;

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_UPLOAD_FILES = 10;
/** Remote boxes without a files API get files in 60 KB steps, so they take smaller files. */
export const MAX_REMOTE_UPLOAD_BYTES = 4 * 1024 * 1024;

/**
 * Upload files into the bot's Library, under uploads/. The bot (sandboxed or not) can write its own Library, so a
 * name it planted there is never followed: the folder must be a real folder inside the Library, and each file is
 * created new (O_EXCL | O_NOFOLLOW), with " (2)", " (3)"… added when the name is taken.
 */
configApi.post('/bots/:id/files/upload', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  // The form is read into memory whole, so a body larger than the most a batch may hold is refused before reading.
  const declared = Number(c.req.header('content-length') ?? 0);
  if (declared > MAX_UPLOAD_FILES * MAX_UPLOAD_BYTES + 1024 * 1024) return c.json({ error: 'That upload is too large.' }, 413);
  const form = await c.req.parseBody({ all: true }).catch(() => null);
  if (!form) return c.json({ error: 'expected a form with files' }, 400);
  const raw = form['file'];
  const files = (Array.isArray(raw) ? raw : [raw]).filter((f): f is File => typeof f === 'object' && f !== null && 'arrayBuffer' in f);
  if (!files.length) return c.json({ error: 'no files' }, 400);
  if (files.length > MAX_UPLOAD_FILES) return c.json({ error: `Up to ${MAX_UPLOAD_FILES} files at a time.` }, 400);
  // Orgo takes a file over in many small steps, so remote boxes without a files API get a smaller limit.
  const streamed = box.local || (env.computerProvider === 'agent37' && agent37.hasFilesApi());
  const limit = streamed ? MAX_UPLOAD_BYTES : MAX_REMOTE_UPLOAD_BYTES;
  for (const f of files) if (f.size > limit) return c.json({ error: `${f.name} is over ${limit / 1024 / 1024} MB.` }, 413);
  // Every name is checked before anything is written, so a bad name never leaves half a batch saved.
  const names = files.map((f) => uploadName(f.name));
  if (names.some((n) => !n)) return c.json({ error: 'bad file name' }, 400);
  const saved: string[] = [];
  try {
    for (let i = 0; i < files.length; i++) saved.push(await saveToLibrary(b, 'uploads', names[i]!, Buffer.from(await files[i]!.arrayBuffer())));
    return c.json({ saved });
  } catch (e: any) {
    if (e instanceof LibraryWriteError) return c.json({ error: e.message.replace('folder is not', 'uploads folder is not'), saved }, e.status);
    return c.json({ error: clientBoxError(e, 'that upload'), saved }, 502);
  }
});

configApi.get('/bots/:id/files/raw', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  const remote = !box.local && env.computerProvider === 'agent37';
  if (!b || (!box.local && !remote)) return c.json({ error: 'not found' }, 404);
  const rel = safeRel(c.req.query('path'));
  if (!rel) return c.json({ error: 'bad path' }, 400);
  const root = `${LIB_ROOT}/${b.id}`;
  if (remote) {
    try {
    // Follow links on the box too, so a link inside the library cannot point outside it.
    const mine = boxFor(c.get('user').id);
    const q = mine.quote;
    const where = await mine.bash(`f=$(realpath -e -- ${q(`${root}/${rel}`)}) && r=$(realpath -e -- ${q(root)}) && case "$f" in "$r"/*) [ -f "$f" ] && printf %s "$f";; esac`, 30);
    // printf %s prints the path exactly: no trim, so names with leading or trailing spaces still match.
    const real = where.exit_code === 0 ? where.output : '';
    const buf = real ? await mine.readFile(real) : null;
    if (!buf) return c.json({ error: 'not found' }, 404);
    return new Response(new Uint8Array(buf), { headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(buf.length),
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(rel.split('/').pop()!)}`,
      'x-content-type-options': 'nosniff',
    } });
    } catch (e: any) {
      // Too large for exec, or the box unreachable: say so, rather than a bare 500 (in words a client may read).
      return c.json({ error: clientBoxError(e, 'that download') }, 502);
    }
  }
  let file: string;
  try {
    // Follow links before checking, so a link inside the library cannot point outside it.
    file = fs.realpathSync(`${root}/${rel}`);
    if (!file.startsWith(fs.realpathSync(root) + '/') || !fs.statSync(file).isFile()) throw new Error('outside');
  } catch {
    return c.json({ error: 'not found' }, 404);
  }
  const name = rel.split('/').pop()!;
  return new Response(Readable.toWeb(fs.createReadStream(file)) as ReadableStream, {
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(fs.statSync(file).size),
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      'x-content-type-options': 'nosniff',
    },
  });
});

// ---------- computer: screens, reset, hibernation ----------

// ---------- 9Router (Settings > Models) ----------

/** What Settings shows for 9Router: catalog, connected providers (never their keys), model groups, switches. */
configApi.get('/computer/models-router', async (c) => {
  return c.json({ status: await routerStatus(), providers: ROUTER_PROVIDERS, excluded: ROUTER_EXCLUDED, features: ROUTER_FEATURES, models: ROUTER_MODELS });
});

/** hq-auto's decisions over the last days (default 7): how many calls could go to the cheaper model. Owner only. */
configApi.get('/computer/models-router/decisions', (c) => {
  if (!ownsComputer(c.get('user'))) return c.json({ error: 'Only the owner of the Bots’ computer sees the router’s decisions.' }, 403);
  const days = Math.min(Math.max(Number(c.req.query('days')) || 7, 1), 30);
  return c.json(routerReport(days));
});

configApi.post('/computer/models-router/keys', async (c) => {
  const p = await c.req.json().catch(() => ({}));
  try {
    return c.json(await addRouterKey(String(p.provider ?? ''), String(p.apiKey ?? ''), { accountId: typeof p.accountId === 'string' ? p.accountId : undefined }));
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e) }, e instanceof RouterUserError ? 400 : 502);
  }
});

configApi.delete('/computer/models-router/keys/:id', async (c) => {
  try { await removeRouterKey(c.req.param('id')); return c.json({ ok: true }); }
  catch (e: any) { return c.json({ error: String(e?.message ?? e) }, e instanceof RouterUserError ? 400 : 502); }
});

configApi.patch('/computer/models-router/features', async (c) => {
  const p = await c.req.json().catch(() => ({}));
  if (!isRouterFeature(p.feature) || typeof p.on !== 'boolean') return c.json({ error: 'Unknown switch.' }, 400);
  try { await setRouterFeature(p.feature, p.on); return c.json({ ok: true }); }
  catch (e: any) { return c.json({ error: String(e?.message ?? e) }, 502); }
});

configApi.post('/computer/models-router/test', async (c) => {
  const p = await c.req.json().catch(() => ({}));
  const model = String(p.model ?? '');
  if (!(ROUTER_MODELS as readonly string[]).includes(model)) return c.json({ error: 'Unknown model group.' }, 400);
  return c.json(await testModel(model));
});

/** Settings → Models → Cloudflare AI: what is set up and how much was used, never the key. Owner only: it is the owner's account. */
configApi.get('/computer/cloudflare', async (c) => {
  if (!ownsComputer(c.get('user'))) return c.json({ status: null });
  return c.json({ status: await cloudflareStatus() });
});
configApi.post('/computer/cloudflare/test', async (c) => {
  if (!ownsComputer(c.get('user'))) return c.json({ error: 'Only the owner of the Bots’ computer can test this.' }, 403);
  const p = await c.req.json().catch(() => null);
  if (!isCloudflareTest(p?.what)) return c.json({ error: 'Unknown test.' }, 400);
  // A test picture is a drawing like any other, so it counts toward the same hourly limit.
  if (p.what === 'avatar' && !allowDrawing(c.get('user').id)) return c.json({ error: 'That is all the drawings for this hour. Try again later.' }, 429);
  return c.json(await testCloudflare(p.what));
});

/** Keys reach every agent on the computer, so only the person who owns it (its primary bot) manages them. */
const ownsComputer = (u: { id: string; actorId?: string }) =>
  (u.actorId ?? u.id) === u.id && !!db.prepare("SELECT 1 FROM bots WHERE user_id=? AND engine='primary'").get(u.id);
const KEYS_ELSEWHERE = 'Keys can be saved once the app runs on the Bots’ computer.';

// The DeepSeek and OpenRouter keys also open the DeepSeek Harness, named only where this server offers it (HIDDEN_HARNESSES).
const keyNote = (p: (typeof KEY_PROVIDERS)[number]) => ((p.id === 'deepseek' || p.id === 'openrouter') && !harnessHidden('deepseek') ? `${p.note} Also the DeepSeek Harness.` : p.note);
/** Which providers have a key saved. A saved key is never sent back. */
const keyList = () => { const saved = savedKeys(); return KEY_PROVIDERS.map((p) => ({ id: p.id, name: p.name, keyUrl: p.keyUrl, note: keyNote(p), saved: !!saved[p.id] })); };

configApi.get('/computer/provider-keys', (c) => {
  if (!box.local || !ownsComputer(c.get('user'))) return c.json({ providers: [], manage: false });
  return c.json({ providers: keyList(), manage: true });
});

configApi.put('/computer/provider-keys/:id', async (c) => {
  if (!box.local) return c.json({ error: KEYS_ELSEWHERE }, 409);
  if (!ownsComputer(c.get('user'))) return c.json({ error: 'Only the owner of the Bots’ computer manages its keys.' }, 403);
  const id = c.req.param('id');
  if (!keyProvider(id)) return c.json({ error: 'Unknown provider.' }, 404);
  const body = (await c.req.json<{ key?: unknown } | null>().catch(() => null)) ?? {};
  try {
    const applied = setProviderKey(id, cleanKey(body.key));
    return c.json({ providers: keyList(), ...applied });
  } catch (e: any) {
    if (e instanceof KeyError) return c.json({ error: e.message }, 400);
    console.warn('[keys] save failed:', e?.message ?? e);
    return c.json({ error: 'Could not save the key.' }, 500);
  }
});

configApi.delete('/computer/provider-keys/:id', (c) => {
  if (!box.local) return c.json({ error: KEYS_ELSEWHERE }, 409);
  if (!ownsComputer(c.get('user'))) return c.json({ error: 'Only the owner of the Bots’ computer manages its keys.' }, 403);
  const id = c.req.param('id');
  if (!keyProvider(id)) return c.json({ error: 'Unknown provider.' }, 404);
  try { const applied = setProviderKey(id, null); return c.json({ providers: keyList(), ...applied }); }
  catch (e: any) { console.warn('[keys] remove failed:', e?.message ?? e); return c.json({ error: 'Could not remove the key.' }, 500); }
});

/** Model subscriptions and keys on the bots' computer: plan, renewal and which harnesses are signed in. */
configApi.get('/computer/subscriptions', async (c) => {
  // The sign-in files live on the bots' computer; from anywhere else there is nothing to read.
  if (!box.local) return c.json({ subscriptions: [], local: false });
  // The computer's plans are its owner's: another account sees its own sign-ins instead (GET /api/me/models).
  if (!workspaceOwnsComputer(c.get('user').id)) return c.json({ subscriptions: [], local: true, own: true });
  return c.json({ subscriptions: await listSubscriptions(), local: true });
});

/** The runtime profile (mode, data folder, where things live), read-only and for the computer's owner. No secrets. */
configApi.get('/computer/profile', (c) => {
  if (!ownsComputer(c.get('user'))) return c.json({ error: 'Only the owner of the Bots’ computer sees its profile.' }, 403);
  return c.json({ ...describeProfile(), computerProvider: env.computerProvider, localBox: env.localBox, onComputer: env.onBox });
});

configApi.get('/computer/details', (c) => {
  const userId = c.get('user').id;
  const leases = db.prepare('SELECT bot_id, screen_id, last_used_at FROM screens WHERE user_id=? ORDER BY last_used_at DESC').all(userId) as any[];
  return c.json({
    computer: computerState(userId),
    screens: leases.map((l) => ({ botId: l.bot_id, screenId: l.screen_id, lastUsedAt: l.last_used_at })),
    hibernation: { idleMinutes: idleConfig.idleMin, viewers: viewerCount(userId), dryRun: idleConfig.dryRun },
  });
});

/** Give a bot a clean screen: close what is open and bring its browser back to its home screen. Logins stay. */
configApi.post('/bots/:id/screen/reset', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  try {
    await resetBotScreen(user.id, b.id);
    hub.emit(user.id, { type: 'computer', state: computerState(user.id) });
    return c.json({ ok: true });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
  }
});
