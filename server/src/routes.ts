import crypto from 'node:crypto';
import { isPortraitPreset } from './portraits.js';
import { Cron } from 'croner';
import { policyCatalog, toolMap } from './agent/tools.js';
import { audit } from './lib/telemetry.js';
import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { db, now } from './db.js';
import { env } from './env.js';
import { newId } from './lib/ids.js';
import { appLimit } from './lib/paging.js';
import { jsonObject } from './lib/json.js';
import { hub } from './lib/hub.js';
import { checkPassword, passwordLoginOn } from './password-login.js';
import { stopJobsOf } from './pi-durable.js';
import { freeLlm } from './free-llm.js';
import { hqRouter } from './model-router.js';
import { mcpToken } from './engine.js';
import { getConnInfo } from '@hono/node-server/conninfo';
import { createSession, destroySession, isOwnerKey, requireUser, screenTicket, userFromCookieHeader, type AuthVars } from './lib/auth.js';
import { allLive, appendRow, clearConversation, clearPendingQuestion, describeCron, emitBot, getBot, getBotRow, getLive, getRow, listBots, listRoutines, listRows, listTasks, toRoutine, updateRow } from './store.js';
import { researchAllowedFor } from './research.js';
import { TemplateError, planFromTemplate, publicTemplates, type Requirement } from './bot-templates.js';
import { SpaceError, getSpace, makePrimary, moveBot, spaceIdFrom, unusedBotName } from './spaces.js';
import { buildflowEnabled } from './buildflow.js';
import { box } from './box.js';
import { deleteWaiting, enqueue, handOffWaiting, interrupt, resolveApproval, runInBotQueue, waitingBot, waitingFor } from './agent/loop.js';
import { computerState, ensureComputer, forgetBotFiles, readyScreen, refreshComputer, releaseScreen, suspendComputer } from './computer.js';
import { assignBox, BoxAssignError, checkBoxAccount, listBoxes, perAccountBoxes, provisionBox } from './boxes.js';
import { assignEngine, provisionEngine, removeEngine, resetEngineSignIn, syncPersona } from './engine.js';
import { deleteMemory, listMemories, memoryBot } from './engine-memory.js';
import { cancelClaudeLogin } from './engine-login.js';
import { HARNESSES, harnessInstalled, harnessRefusalFor, retireHarness } from './harness.js';
import { DEFAULT_OLLAMA_MODEL, OLLAMA_PROVIDER, defaultHarnessModelFor } from './ollama-models.js';
import { cancelSignIn, finishWithCode, isModelProvider, signOut, startSignIn, status as modelSignIns } from './user-models.js';
import { accountKeyList, deepseekShown, hasKey, isAccountKeyProvider, setAccountKey } from './account-keys.js';
import { KeyError } from './provider-keys.js';
import { orgo } from './orgo.js';
import { catalog, COMPOSIO_OFF, composioEnabled, connectedToolkits, deleteConnection, disconnect, googleProfile, startConnect, startGoogleLogin, toolkitInfo } from './composio.js';
import { clearFailures, runRoutine, scheduleRoutine, unscheduleRoutine } from './routines.js';
import { deleteEventTrigger } from './triggers.js';
import { dispatchRoomMessage } from './agent/rooms.js';
import { mirrorUserPostSoon } from './zulip.js';
import { isVoiceEngine, voiceAgentApi, voiceApi } from './voice.js';
import { cancelBridgeJobForQuestion, interruptOpenJobs, resumeBridgeJob } from './grok-jobs.js';
import { TeamError, addMember, listMembers, removeMember, workspaceOf } from './team-members.js';
import { ownsComputer } from './computer-owner.js';
import { accountGithubConnected } from './account-github.js';
import { account as accountGithub, cancelConnect as cancelAccountGithub, connect as connectAccountGithub } from './github-backup.js';
import { cancelDeviceLogin, deviceStatus, startDeviceLogin } from './github-device.js';
import { githubStatus } from './workspace.js';
import { cancelMacroLogin, finishMacroLogin, macroStatus, startMacroLogin } from './macro.js';
import { MacroError } from './macro-client.js';
import { gtmCompany, gtmOverview, gtmThread } from './macro-gtm.js';
import type { AvatarColor, AvatarShape, Toolkit } from './types.js';

export const api = new Hono<AuthVars>();

const SHAPES: AvatarShape[] = ['blob', 'pebble', 'bean', 'egg', 'squircle', 'tablet', 'capsule', 'cylinder', 'hex', 'gem', 'crystal', 'wedge', 'shield', 'dome', 'arch', 'cloud', 'teardrop', 'leaf', 'square', 'sparkle', 'clover', 'flower', 'heart', 'house', 'star'];
const COLORS: AvatarColor[] = ['black', 'brown', 'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'magenta', 'gray'];

function hashPick<T>(id: string, list: T[]): T {
  let h = 0x811c9dc5;
  for (const ch of id) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return list[h % list.length];
}

/** Thrown for things the user can fix; the message is shown to them. */
export class UserError extends Error {}

const agentCount = () => (db.prepare("SELECT COUNT(*) n FROM bots WHERE COALESCE(kind,'agent')<>'team' AND COALESCE(hidden,0)=0").get() as any).n as number;

export function createBot(userId: string, b: { name: string; label?: string; description?: string; instructions?: string; avatarShape?: string; avatarColor?: string; avatarImage?: string; mode?: string; isPrimary?: boolean; spaceId?: unknown; central?: { provider: string; model: string | null }; piDurable?: boolean }) {
  const spaceId = b.isPrimary ? null : spaceIdFrom(userId, b.spaceId);
  // Every bot needs a screen of its own on the one shared computer.
  if (agentCount() >= env.maxBots) throw new UserError(`The team is full: the computer has room for ${env.maxBots} bots. Remove one to add another.`);
  const id = newId('bot');
  const shape = SHAPES.includes(b.avatarShape as AvatarShape) ? b.avatarShape : hashPick(id, SHAPES.slice(0, 13));
  const color = COLORS.includes(b.avatarColor as AvatarColor) ? b.avatarColor : hashPick(id, COLORS.filter((c) => c !== 'black'));
  const image = isPortraitPreset(b.avatarImage) ? b.avatarImage : null;
  db.prepare(
    'INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,avatar_image,mode,is_primary,space_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(id, userId, b.name.trim().slice(0, 60) || 'New Bot', b.label ?? '', b.description ?? '', b.instructions ?? '', shape, color, image, b.mode === 'teammate' ? 'teammate' : 'personal', b.isPrimary ? 1 : 0, spaceId, now(), now());
  // The first bot is the agent that already runs on the computer; the others get an engine of their own.
  const engine = assignEngine(id);
  // Every bot of an account that does not own the computer runs on the free open-weight model with Code Mode on
  // (its engine gets none of the owner's keys or sign-ins: see engine.ts writeHome).
  if (!ownsComputer(userId)) db.prepare('UPDATE bots SET provider=?, model=?, code_mode=1 WHERE id=?').run(env.freeProvider, env.freeModel, id);
  else db.prepare('UPDATE bots SET provider=?, model=? WHERE id=?').run(OLLAMA_PROVIDER, DEFAULT_OLLAMA_MODEL, id);
  // Before its engine starts: that is when the engine is given the Grok sign-in.
  if (b.central) db.prepare('UPDATE bots SET central=1, provider=?, model=?, code_mode=0 WHERE id=?').run(b.central.provider, b.central.model, id);
  if (b.piDurable) db.prepare('UPDATE bots SET pi_durable=1, code_mode=0 WHERE id=?').run(id);
  if (engine === 'managed') provisionEngine(id);
  hub.emit(userId, { type: 'roster' });
  return getBot(id)!;
}

/** A new account's main bot (createBot puts an outside account's bots on the free model). */
function createMainBot(userId: string) {
  return createBot(userId, { name: env.primaryBotName, label: env.primaryBotLabel, description: 'Your main point of contact. Checks in proactively and coordinates work with your other Bots.', avatarShape: 'blob', avatarColor: 'black', isPrimary: true });
}

export function findOrCreateUser(email: string, name?: string, preferId?: string, anyEmail = false) {
  const existing = db.prepare('SELECT * FROM users WHERE lower(email)=lower(?)').get(email) as any;
  if (existing) {
    // An account whose first sign-in could not make its main bot (the computer was full) gets one now, if there is room.
    const lone = workspaceOf(db, existing.id) === existing.id && !db.prepare('SELECT 1 FROM bots WHERE user_id=?').get(existing.id);
    if (lone) { try { createMainBot(existing.id); } catch (e: any) { console.warn('[auth] main bot still not made:', e?.message ?? e); } }
    return { id: existing.id as string, isNew: false };
  }
  if (!anyEmail && env.allowedEmails.length && !env.allowedEmails.includes(email.toLowerCase())) throw new UserError('This account is not allowed to sign in here.');
  const id = preferId ?? newId('usr');
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, email, name ?? email.split('@')[0], now());
  // Account and main bot together: if the bot cannot be made, no half-made account is left behind.
  try { createMainBot(id); } catch (e) { db.prepare('DELETE FROM users WHERE id=?').run(id); throw e; }
  return { id, isNew: true };
}

// ---------- auth ----------

api.get('/auth/me', (c) => {
  const user = userFromCookieHeader(c.req.header('cookie'));
  return c.json({ user, devLogin: env.devLogin, passwordLogin: passwordLoginOn(), demoLogin: !!env.demoEmail });
});

// The demo account (DEMO_EMAIL), one click, no password. It is an outside account like any other new one: its own bots
// on the free model, none of the owner's keys or sign-ins, no Code tools. It is refused if it ever became the owner or a
// member of the owner's workspace, since then one click would open the owner's work to anyone.
api.post('/auth/demo', (c) => {
  if (!env.demoEmail) return c.json({ error: 'There is no demo account on this server.' }, 404);
  try {
    const { id } = findOrCreateUser(env.demoEmail, 'Demo', undefined, true);
    if (ownsComputer(id) || workspaceOf(db, id) !== id) return c.json({ error: 'The demo account is not available.' }, 403);
    createSession(c, id);
    return c.json({ ok: true });
  } catch (e: any) {
    return c.json({ error: e instanceof UserError ? e.message : 'could not open the demo' }, 403);
  }
});

// Email and password, for an address the owner gave a password on the computer (password-login.ts).
api.post('/auth/password', async (c) => {
  const body = await c.req.json<{ email?: string; password?: string }>().catch(() => ({} as { email?: string; password?: string }));
  // Behind Cloudflare every request comes from the tunnel, so its header names the person's address.
  let ip = c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  if (!ip) { try { ip = getConnInfo(c).remote.address; } catch { /* app.request() in tests */ } }
  const r = checkPassword(String(body.email ?? ''), String(body.password ?? ''), ip ?? 'unknown');
  if (!r.ok) return c.json({ error: r.error }, r.status);
  try {
    const { id } = findOrCreateUser(r.email);
    createSession(c, id);
    return c.json({ ok: true });
  } catch (e: any) {
    return c.json({ error: e instanceof UserError ? e.message : 'could not sign in' }, 403);
  }
});

api.get('/auth/google/start', async (c) => {
  // Google sign-in goes through Composio; without its key (DATA_DIR only) it is off.
  if (!composioEnabled()) return c.redirect(`${env.appUrl}/?login=unavailable`);
  const attemptId = newId('login');
  const provisional = newId('usr');
  const cb = `${env.serverUrl}/api/auth/google/callback?attempt=${attemptId}`;
  let started: Awaited<ReturnType<typeof startGoogleLogin>>;
  try {
    started = await startGoogleLogin(provisional, cb);
    if (!started.redirectUrl) throw new Error('Composio returned no sign-in address');
  } catch (e: any) {
    // The browser is on this address itself, so a thrown error would leave the person on a blank "Internal Server Error".
    const badKey = (e?.status ?? e?.statusCode ?? e?.cause?.status) === 401 || /invalid api key/i.test(String(e?.message));
    console.error(`[auth] Google sign-in could not start${badKey ? ': Composio refused COMPOSIO_API_KEY; replace it in .env and restart' : ''}:`, e?.message ?? e);
    return c.redirect(`${env.appUrl}/?login=error`);
  }
  const { redirectUrl, connectedAccountId } = started;
  db.prepare('INSERT INTO login_attempts(id,provisional_user_id,connected_account_id,created_at) VALUES (?,?,?,?)').run(attemptId, provisional, connectedAccountId ?? null, now());
  return c.redirect(redirectUrl);
});

api.get('/auth/google/callback', async (c) => {
  const attempt = db.prepare('SELECT * FROM login_attempts WHERE id=?').get(c.req.query('attempt') ?? '') as any;
  const caId = c.req.query('connected_account_id') ?? attempt?.connected_account_id;
  if (!attempt || c.req.query('status') === 'failed' || !caId) return c.redirect(`${env.appUrl}/?login=failed`);
  if (attempt.connected_account_id && caId !== attempt.connected_account_id) return c.redirect(`${env.appUrl}/?login=failed`);
  db.prepare('DELETE FROM login_attempts WHERE id=?').run(attempt.id);
  try {
    const profile = await googleProfile(caId);
    const { id, isNew } = findOrCreateUser(profile.email, profile.name, attempt.provisional_user_id);
    // Existing user: the Gmail connection made for sign-in belongs to a throwaway id; remove it.
    if (!isNew && id !== attempt.provisional_user_id) await deleteConnection(caId);
    createSession(c, id);
    return c.redirect(`${env.appUrl}/`);
  } catch (e: any) {
    console.error('[auth] google callback', e);
    return c.redirect(`${env.appUrl}/?login=failed`);
  }
});

api.post('/auth/dev', async (c) => {
  if (!env.devLogin) return c.json({ error: 'disabled' }, 403);
  const { email, name } = await c.req.json<{ email: string; name?: string }>();
  if (!email?.includes('@')) return c.json({ error: 'email required' }, 400);
  try {
    const { id } = findOrCreateUser(email, name);
    createSession(c, id);
    return c.json({ ok: true });
  } catch (e: any) {
    return c.json({ error: e instanceof UserError ? e.message : 'could not sign in' }, 403);
  }
});

/** One-time sign-in links made by the owner endpoint. Kept in memory: a restart drops them. */
const signInLinks = new Map<string, { userId: string; expires: number }>();

// Sign-in for whoever runs the server, without Google: the key only exists on the machine (see isOwnerKey).
// With `link`, it answers with a link that signs one browser in, once (scripts/sign-in-link.sh).
api.post('/auth/owner', async (c) => {
  if (!isOwnerKey((c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, ''))) return c.json({ error: 'forbidden' }, 403);
  const { email, name, link } = await c.req.json<{ email: string; name?: string; link?: boolean }>();
  if (!email?.includes('@')) return c.json({ error: 'email required' }, 400);
  try {
    const { id } = findOrCreateUser(email, name);
    if (link) {
      const token = crypto.randomBytes(24).toString('base64url');
      signInLinks.set(token, { userId: id, expires: Date.now() + 15 * 60_000 });
      return c.json({ ok: true, url: `${env.appUrl}/api/auth/link/${token}` });
    }
    createSession(c, id);
    return c.json({ ok: true });
  } catch (e: any) {
    return c.json({ error: e instanceof UserError ? e.message : 'could not sign in' }, 403);
  }
});

api.get('/auth/link/:token', (c) => {
  const token = c.req.param('token');
  const l = signInLinks.get(token);
  signInLinks.delete(token);
  if (!l || l.expires < Date.now()) return c.text('This sign-in link was already used or has expired. Ask for a new one.', 410);
  createSession(c, l.userId);
  return c.redirect('/');
});

// The free model for other accounts' bots, through Bot HQ (free-llm.ts). The bot's own token, not a session.
api.all('/free-llm/:botId/v1/*', (c) => freeLlm(c, mcpToken));

// hq-auto: Bot HQ picks the model for each call, then passes it on to 9Router (model-router.ts). The bot's own token.
api.all('/hq-router/:botId/v1/*', (c) => hqRouter(c, mcpToken));
// The self-hosted voice worker (voice.ts, voiceAgentApi). The call's own signed token, not a session.
api.route('/voice-agent', voiceAgentApi);

api.post('/auth/logout', (c) => { destroySession(c); return c.json({ ok: true }); });

// everything below requires a session
api.use('/*', async (c, next) => {
  if (c.req.path.startsWith('/api/auth/') || c.req.path.startsWith('/api/apps/callback') || c.req.path === '/api/health') return next();
  return requireUser(c, next);
});

// ---------- workspace members ----------

api.get('/team-members', (c) => {
  const u = c.get('user');
  return c.json({ owner: u.actorId === u.id, workspaceOwner: u.workspaceOwner ?? null, members: listMembers(db, u.id) });
});

api.post('/team-members', async (c) => {
  const u = c.get('user');
  if (u.actorId !== u.id) return c.json({ error: 'Only the workspace owner can add people.' }, 403);
  const { email } = await c.req.json<{ email: string }>().catch(() => ({ email: '' }));
  try {
    const { lead, ...r } = addMember(db, u.id, email);
    hub.emit(u.id, { type: 'roster' });
    // Their Bot Central ran on their own Grok plan: it moves to this workspace's sign-in once any turn under way is done.
    if (lead) runInBotQueue(lead, () => resetEngineSignIn(lead)).catch((e) => console.warn('[grok-central] moving to the workspace’s sign-in failed', e?.message ?? e));
    return c.json(r);
  } catch (e) {
    if (e instanceof TeamError) return c.json({ error: e.message }, 400);
    throw e;
  }
});

api.delete('/team-members/:id', (c) => {
  const u = c.get('user');
  if (u.actorId !== u.id) return c.json({ error: 'Only the workspace owner can remove people.' }, 403);
  return removeMember(db, u.id, c.req.param('id')) ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
});

// ---------- Macro (macro.com) for every bot ----------

api.get('/macro', (c) => c.json(macroStatus()));

api.post('/macro/login', async (c) => {
  const u = c.get('user');
  if (u.actorId !== u.id) return c.json({ error: 'Only the workspace owner can sign in to Macro.' }, 403);
  try { return c.json({ url: await startMacroLogin() }); }
  catch (e) { return c.json({ error: e instanceof Error ? e.message : 'Could not start the Macro sign-in' }, 400); }
});

api.post('/macro/login/finish', async (c) => {
  const u = c.get('user');
  if (u.actorId !== u.id) return c.json({ error: 'Only the workspace owner can sign in to Macro.' }, 403);
  const { redirect } = await c.req.json<{ redirect: string }>().catch(() => ({ redirect: '' }));
  try { return c.json(await finishMacroLogin(redirect)); }
  catch (e) { return c.json({ error: e instanceof Error ? e.message : 'Macro sign-in did not finish' }, 400); }
});

api.delete('/macro/login', (c) => { cancelMacroLogin(); return c.json({ ok: true }); });

// GTM view: the Macro workspace (CRM when on, else email-derived companies and contacts), read-only.
const macroGuard = async (c: any, fn: () => Promise<Response>) => {
  try { return await fn(); } catch (e) {
    if (e instanceof MacroError) return c.json({ error: e.message }, e.status);
    throw e;
  }
};
api.get('/macro/gtm', (c) => macroGuard(c, async () => c.json(await gtmOverview(c.req.query('q'), c.req.query('fresh') === '1'))));
api.get('/macro/gtm/thread/:id', (c) => macroGuard(c, async () => c.json(await gtmThread(c.req.param('id')))));
api.get('/macro/gtm/company', (c) => macroGuard(c, async () => c.json(await gtmCompany(c.req.query('id'), c.req.query('domain')))));

// ---------- events (SSE) ----------

api.get('/events', (c) => {
  const user = c.get('user');
  return streamSSE(c, async (stream) => {
    const queue: string[] = [];
    let wake: (() => void) | null = null;
    const unsub = hub.subscribe(user.id, (ev) => { queue.push(JSON.stringify(ev)); wake?.(); });
    stream.onAbort(() => { unsub(); wake?.(); });
    await stream.writeSSE({ data: JSON.stringify({ type: 'hello', serverTime: now() }) });
    while (!stream.aborted) {
      if (!queue.length) {
        await Promise.race([new Promise<void>((r) => (wake = r)), new Promise((r) => setTimeout(r, 20_000))]);
        wake = null;
        if (!queue.length) { await stream.writeSSE({ data: JSON.stringify({ type: 'ping' }) }); continue; }
      }
      while (queue.length) await stream.writeSSE({ data: queue.shift()! });
    }
    unsub();
  });
});

// ---------- bots ----------

const ownBot = (userId: string, id: string) => {
  const b = getBotRow(id);
  return b && b.user_id === userId ? b : null;
};

api.get('/bots', (c) => c.json({ bots: listBots(c.get('user').id), live: allLive(c.get('user').id) }));

/** Connections set up on this server that templates may require. */
const templateConnections = (u: { id: string; actorId?: string }): ReadonlySet<Requirement> =>
  new Set<Requirement>([...(buildflowEnabled() ? ['buildflow' as const] : []), ...(researchAllowedFor(u) ? ['research' as const] : [])]);

api.get('/bot-templates', (c) => c.json({ templates: publicTemplates(templateConnections(c.get('user'))) }));

/**
 * The GitHub account a new Bot works with (the Connect GitHub step in Create New Bot). In the owner's workspace it
 * is the computer's own gh sign-in; any other account connects its own (the one Settings → Backups uses too).
 * `connected` is the GitHub login, or null.
 */
api.get('/github-account', async (c) => {
  const id = c.get('user').id;
  if (ownsComputer(id)) {
    const s = await githubStatus().catch(() => null);
    return c.json({ computer: true, connected: s?.signedIn ? s.account : null, device: deviceStatus() });
  }
  const who = await accountGithub(id).catch(() => null);
  return c.json({ computer: false, connected: who?.login ?? null, device: deviceStatus(`user:${id}`) });
});
/** Starts the GitHub device sign-in and returns the code to type at github.com/login/device. */
api.post('/github-account/connect', async (c) => {
  const id = c.get('user').id;
  try { return c.json(ownsComputer(id) ? await startDeviceLogin() : await connectAccountGithub(id)); }
  catch (e: any) { return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502); }
});
api.delete('/github-account/connect', (c) => {
  const id = c.get('user').id;
  if (ownsComputer(id)) cancelDeviceLogin(); else cancelAccountGithub(id);
  return c.json({ ok: true });
});

/** A new Bot from a template: its persona and instructions, the agent program it runs on, and its first routine. */
function createFromTemplate(user: { id: string; actorId?: string }, body: any) {
  const userId = user.id;
  const plan = planFromTemplate(String(body.template), body.inputs ?? {}, { name: body.name, timezone: body.timezone, available: templateConnections(user) });
  const outside = !ownsComputer(userId);
  // In the owner's workspace the bot uses the computer's GitHub; another account connects its own first.
  if (plan.needsGithub && outside && !accountGithubConnected(userId)) throw new TemplateError('Connect your GitHub account first: this Bot opens pull requests with it.');
  // Two businesses using one template would otherwise both get a "Dispatch Lead", and bots are addressed by name.
  const spaceId = spaceIdFrom(userId, body.spaceId);
  const name = unusedBotName(userId, plan.bot.name, spaceId ? getSpace(userId, spaceId)!.name : null);
  const bot = createBot(userId, { ...plan.bot, name, avatarShape: body.avatarShape, avatarImage: body.avatarImage ?? plan.bot.avatarImage, mode: body.mode, spaceId });

  const def = HARNESSES.find((h) => h.id === plan.harness);
  const refused = def && def.id !== 'hermes' && outside ? harnessRefusalFor(userId, def.id) : null;
  if (def && refused) {
    appendRow(bot.id, 'notice', { type: 'notice', tone: 'info', text: `This Bot runs on Hermes with your free open-weight model and Code Mode for now. ${refused} It works in GitHub with your own account.` });
  } else if (def && def.id !== 'hermes' && box.local && harnessInstalled(def)) {
    db.prepare('UPDATE bots SET harness=?, harness_model=?, provider=NULL, model=NULL, updated_at=? WHERE id=?').run(def.id, defaultHarnessModelFor(def.id, ownsComputer(userId) || hasKey(userId, 'ollama-cloud')), now(), bot.id);
  } else if (def && def.id !== 'hermes') {
    appendRow(bot.id, 'notice', { type: 'notice', tone: 'warn', text: `${def.name} is not installed on the computer, so this Bot runs on Hermes for now. Switch it in the Engine panel once ${def.name} is installed.` });
  }

  const id = newId('rt');
  const r = plan.routine;
  db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,1,?)').run(id, bot.id, r.name, r.prompt, r.schedule, r.timezone, now());
  scheduleRoutine(toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(id)));
  appendRow(bot.id, 'event', { type: 'event', event: 'routine-created', text: `Routine created: ${r.name} · ${describeCron(r.schedule)}`, ref: id });
  hub.emit(userId, { type: 'routines', botId: bot.id });
  return getBot(bot.id)!;
}

api.post('/bots', async (c) => {
  const body = await jsonObject(c);
  if (!body) return c.json({ error: 'expected a JSON object describing the bot' }, 400);
  // createBot does name.trim(); without this an object that has no name throws a TypeError and becomes a 500.
  if (!body.template && typeof body.name !== 'string') return c.json({ error: 'Give the bot a name' }, 400);
  try {
    const userId = c.get('user').id;
    return c.json({ bot: body?.template ? createFromTemplate(c.get('user'), body) : createBot(userId, { ...body, central: undefined, piDurable: undefined }) }); // only their own routes make a Bot Central or a Hermes + Pi
  } catch (e: any) {
    if (e instanceof UserError) return c.json({ error: e.message }, 409);
    if (e instanceof TemplateError) return c.json({ error: e.message }, 400);
    if (e instanceof SpaceError) return c.json({ error: e.message }, e.status);
    throw e;
  }
});

api.patch('/bots/:id', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const p = await jsonObject(c);
  if (!p) return c.json({ error: 'expected a JSON object of the fields to change' }, 400);
  const image = p.avatarImage;
  if (image !== undefined && image !== null &&
      (typeof image !== 'string' || image.length > 180_000 ||
       !(isPortraitPreset(image) || /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(image)))) {
    return c.json({ error: 'Choose a portrait or import a smaller image.' }, 400);
  }
  if (p.voiceEngine !== undefined && !isVoiceEngine(p.voiceEngine)) return c.json({ error: 'Pick one of the voice engines listed.' }, 400);
  const cols: Record<string, string> = { name: 'name', label: 'label', description: 'description', instructions: 'instructions', avatarShape: 'avatar_shape', avatarColor: 'avatar_color', mode: 'mode', effort: 'effort', pinned: 'pinned', voice: 'voice', voiceSpeed: 'voice_speed', voiceLanguage: 'voice_language', voiceEngine: 'voice_engine', codeMode: 'code_mode' };
  cols.avatarImage = 'avatar_image';
  // First, so a refused move changes nothing else.
  if (p.spaceId !== undefined) {
    try { moveBot(c.get('user').id, b.id, p.spaceId); } catch (e) {
      if (e instanceof SpaceError) return c.json({ error: e.message }, e.status);
      throw e;
    }
  }
  for (const [k, col] of Object.entries(cols)) {
    if (p[k] !== undefined) db.prepare(`UPDATE bots SET ${col}=?, updated_at=? WHERE id=?`).run(typeof p[k] === 'boolean' ? (p[k] ? 1 : 0) : p[k], now(), b.id);
  }
  if (b.kind !== 'team') {
    if (['name', 'label', 'description', 'spaceId'].some((k) => p[k] !== undefined)) syncPersona(b.id);
    // Its desktop carries its name and colour: dress the screen again, if it has one.
    const looks = ['name', 'label', 'avatarShape', 'avatarColor'].some((k) => p[k] !== undefined);
    if (looks && db.prepare('SELECT 1 FROM screens WHERE bot_id=?').get(b.id)) {
      readyScreen(b.user_id, b.id, { redress: true }).catch((e) => console.warn('[computer] redress failed', e?.message ?? e));
    }
  }
  emitBot(b.id);
  // Workspace counts changed with the move.
  if (p.spaceId !== undefined) hub.emit(b.user_id, { type: 'roster' });
  return c.json({ bot: getBot(b.id) });
});

api.delete('/bots/:id', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id);
  interruptOpenJobs(b.id, 'bot removed'); // bridge jobs on this bot end with a callback instead of hanging
  cancelClaudeLogin(b.id); // a sign-in left waiting must not outlive the bot's home
  await stopJobsOf(b.id); // durable jobs run apart from its turns
  retireHarness(b.id); // and no queued turn may start one again while the bot is removed
  for (const r of listRoutines(b.id)) {
    unscheduleRoutine(r.id);
    await deleteEventTrigger(r.id).catch(() => {});
  }
  if (b.kind !== 'team') {
    await removeEngine(b.id).catch((e) => console.warn('[engine] remove failed', e?.message ?? e));
    await releaseScreen(b.id).catch((e) => console.warn('[computer] release failed', e?.message ?? e));
    await forgetBotFiles(b.id).catch((e) => console.warn('[computer] cleanup failed', e?.message ?? e));
  }
  db.prepare('DELETE FROM screens WHERE bot_id=?').run(b.id);
  db.prepare('DELETE FROM bots WHERE id=?').run(b.id);
  hub.emit(c.get('user').id, { type: 'roster' });
  hub.emit(c.get('user').id, { type: 'board' }); // its cards are now unassigned
  return c.json({ ok: true });
});

api.post('/bots/:id/primary', (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  try { makePrimary(user.id, b.id); } catch (e) {
    if (e instanceof SpaceError) return c.json({ error: e.message }, e.status);
    throw e;
  }
  hub.emit(user.id, { type: 'roster' });
  return c.json({ ok: true });
});

api.post('/bots/:id/read', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  db.prepare('UPDATE bots SET unread=0 WHERE id=?').run(b.id);
  emitBot(b.id);
  return c.json({ ok: true });
});

// ---------- conversation ----------

api.get('/bots/:id/rows', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const beforeSeq = c.req.query('beforeSeq') ? Number(c.req.query('beforeSeq')) : undefined;
  return c.json({ generation: b.generation, rows: listRows(b.id, { beforeSeq, limit: Number(c.req.query('limit') ?? 200) }) });
});

api.post('/bots/:id/messages', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const { text } = await c.req.json<{ text: string }>();
  if (!text?.trim()) return c.json({ error: 'empty' }, 400);
  // A workspace member's message carries their name, and the bot is told who is talking.
  const u = c.get('user');
  const author = u.actorId && u.actorId !== u.id ? u.name : undefined;
  const row = appendRow(b.id, 'message', { type: 'message', role: 'user', text: text.trim(), ...(author ? { author } : {}) });
  const said = author ? `[From ${author} <${u.email}>, a teammate in ${u.workspaceOwner ?? 'the owner'}'s workspace]\n${text.trim()}` : text.trim();
  // Group chats dispatch to their member Bots instead of running their own loop.
  if (b.kind === 'team') { dispatchRoomMessage(b.id, said, enqueue); mirrorUserPostSoon(b.id, author ?? u.name, text.trim()); }
  // Any pending question card is answered by a free-text message. A Grok Bot job's question resumes that job.
  else {
    const q = getLive(b.id).question;
    if (!(q && resumeBridgeJob(b.id, q.seq, said))) enqueue(b.id, { type: 'user', text: said });
  }
  return c.json({ row });
});

api.post('/bots/:id/interrupt', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id);
  return c.json({ ok: true });
});

api.post('/bots/:id/fresh', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id);
  interruptOpenJobs(b.id, 'conversation reset in HQ');
  clearConversation(b.id);
  // The old conversation's question is gone with it; a stale "waiting" state would also hold back queued work.
  const stale = getLive(b.id).question;
  if (stale) clearPendingQuestion(b.id, stale.seq);
  emitBot(b.id);
  return c.json({ ok: true });
});

api.post('/approvals/:id', async (c) => {
  const { decision } = await c.req.json<{ decision: 'allow' | 'always' | 'deny' }>();
  try { resolveApproval(c.get('user').id, c.req.param('id'), decision); } catch { return c.json({ error: 'not found' }, 404); }
  return c.json({ ok: true });
});

api.post('/bots/:id/cards/:seq/answer', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const row = getRow(b.id, Number(c.req.param('seq')));
  const { answer } = await c.req.json<{ answer: string }>();
  if (!row || row.body.type !== 'card' || row.body.card !== 'question') return c.json({ error: 'not a question' }, 400);
  updateRow(b.id, row.seq, { ...row.body, status: 'answered', answer });
  appendRow(b.id, 'message', { type: 'message', role: 'user', text: answer });
  clearPendingQuestion(b.id, row.seq); // stop showing "needs you" now, not whenever the next turn starts
  // A Grok Bot job's question resumes and completes that job; any other question is a normal user turn.
  if (!resumeBridgeJob(b.id, row.seq, answer)) enqueue(b.id, { type: 'user', text: `[Answer to "${row.body.question}"] ${answer}` });
  return c.json({ ok: true });
});

api.post('/bots/:id/cards/:seq/dismiss', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const row = getRow(b.id, Number(c.req.param('seq')));
  if (!row || row.body.type !== 'card') return c.json({ error: 'not a card' }, 400);
  const body: any = { ...row.body, status: row.body.card === 'connect' ? 'skipped' : 'dismissed' };
  updateRow(b.id, row.seq, body);
  if (row.body.card === 'question') {
    clearPendingQuestion(b.id, row.seq);
    cancelBridgeJobForQuestion(b.id, row.seq); // a Grok Bot job waiting on it is cancelled and reported
  }
  if (row.body.card === 'connect') enqueue(b.id, { type: 'system', text: `The user skipped connecting ${row.body.toolkitName}. Continue without it.` });
  return c.json({ ok: true });
});

// ---------- routines / tasks / memories ----------

api.get('/bots/:id/routines', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ routines: listRoutines(b.id) }) : c.json({ error: 'not found' }, 404);
});

// ---------- model sign-ins from the browser (Settings → Subscriptions) ----------
// An outside account: its own. The computer's owner: the computer's, which the Code tools and every bot of the
// owner use (user-models.ts). A team member sees the computer's but may not change them.

/**
 * The account's own model API keys, for its Bots' harnesses (account-keys.ts). The computer's owner has none here:
 * its keys are the computer's (Settings → Subscriptions → API keys). Only the account itself changes them, not a
 * team member working in it. A key is never sent back.
 */
const keysRefusal = (user: { id: string; actorId?: string }) =>
  ownsComputer(user.id) ? 'Your keys are the computer’s: set them under API keys.' : (user.actorId ?? user.id) !== user.id ? 'Only the workspace’s owner can change its keys.' : null;
api.get('/me/keys', (c) => {
  const user = c.get('user');
  if (ownsComputer(user.id)) return c.json({ computer: true, manage: false, deepseek: deepseekShown(), keys: [] });
  return c.json({ computer: false, manage: !keysRefusal(user), deepseek: deepseekShown(), keys: accountKeyList(user.id) });
});
api.put('/me/keys/:id', async (c) => {
  const user = c.get('user'), id = c.req.param('id');
  if (!isAccountKeyProvider(id)) return c.json({ error: 'Unknown provider.' }, 400);
  const refusal = keysRefusal(user);
  if (refusal) return c.json({ error: refusal }, 409);
  const body = (await c.req.json<{ key?: unknown } | null>().catch(() => null)) ?? {};
  try { setAccountKey(user.id, id, typeof body.key === 'string' ? body.key : ''); }
  catch (e: any) {
    if (e instanceof KeyError) return c.json({ error: e.message }, 400);
    console.warn('[keys] account key save failed:', e?.message ?? e);
    return c.json({ error: 'Could not save the key.' }, 500);
  }
  return c.json({ computer: false, manage: true, deepseek: deepseekShown(), keys: accountKeyList(user.id) });
});
api.delete('/me/keys/:id', (c) => {
  const user = c.get('user'), id = c.req.param('id');
  if (!isAccountKeyProvider(id)) return c.json({ error: 'Unknown provider.' }, 400);
  const refusal = keysRefusal(user);
  if (refusal) return c.json({ error: refusal }, 409);
  try { setAccountKey(user.id, id, null); }
  catch (e: any) { console.warn('[keys] account key remove failed:', e?.message ?? e); return c.json({ error: 'Could not remove the key.' }, 500); }
  return c.json({ computer: false, manage: true, deepseek: deepseekShown(), keys: accountKeyList(user.id) });
});

/** `computer: true` = these are the computer's sign-ins; `manage` = this person may sign them in or out. */
api.get('/me/models', (c) => {
  const user = c.get('user');
  const computer = ownsComputer(user.id);
  return c.json({ computer, manage: !computer || (user.actorId ?? user.id) === user.id, models: modelSignIns(user.id) });
});

/** A team member in the owner's workspace: they may see the computer's sign-ins but not change them. */
const notOwnerOfComputer = (user: { id: string; actorId?: string }) => ownsComputer(user.id) && (user.actorId ?? user.id) !== user.id;
const NOT_OWNER = 'Only the computer’s owner can change its sign-ins.';
const modelRefusal = (user: { id: string; actorId?: string }) =>
  notOwnerOfComputer(user) ? NOT_OWNER : !box.local ? 'Sign-in runs on the computer. It works once the app runs on that computer.' : null;

/** Starts a sign-in: the link to open, and the code to enter there (Claude shows its code after, for /finish). */
api.post('/me/models/:provider/start', async (c) => {
  const id = c.get('user').id, p = c.req.param('provider');
  if (!isModelProvider(p)) return c.json({ error: 'unknown provider' }, 400);
  const no = modelRefusal(c.get('user'));
  if (no) return c.json({ error: no }, 409);
  try { return c.json({ pending: await startSignIn(id, p) }); }
  catch (e: any) { return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502); }
});

// Claude and Google show a code after sign-in, pasted back here.
api.post('/me/models/:provider/finish', async (c) => {
  const id = c.get('user').id, p = c.req.param('provider');
  if (p !== 'claude' && p !== 'gemini') return c.json({ error: 'unknown provider' }, 400);
  const no = modelRefusal(c.get('user'));
  if (no) return c.json({ error: no }, 409);
  const { code } = ((await c.req.json().catch(() => null)) ?? {}) as { code?: string };
  try { await finishWithCode(id, p, String(code ?? '')); return c.json({ models: modelSignIns(id) }); }
  catch (e: any) { return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 400); }
});

api.delete('/me/models/:provider/start', (c) => {
  const p = c.req.param('provider');
  if (!isModelProvider(p)) return c.json({ error: 'unknown provider' }, 400);
  if (notOwnerOfComputer(c.get('user'))) return c.json({ error: NOT_OWNER }, 409);
  cancelSignIn(c.get('user').id, p);
  return c.json({ ok: true });
});

/** Signs out of a provider: every bot of the account (for the owner, every tool and bot on the computer) loses it at once. */
api.delete('/me/models/:provider', (c) => {
  const id = c.get('user').id, p = c.req.param('provider');
  if (!isModelProvider(p)) return c.json({ error: 'unknown provider' }, 400);
  if (notOwnerOfComputer(c.get('user'))) return c.json({ error: NOT_OWNER }, 409);
  signOut(id, p);
  return c.json({ models: modelSignIns(id) });
});

/** Every routine of this account's bots, for the project board. */
api.get('/routines', (c) => {
  const rows = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE b.user_id=? ORDER BY b.created_at, r.created_at').all(c.get('user').id) as any[];
  return c.json({ routines: rows.map(toRoutine) });
});

/** Backup schedules a person can pick for a bot's GitHub backup routine. */
const BACKUP_SCHEDULES: Record<string, (hour: number, weekday: number) => string> = {
  hourly: () => '0 * * * *',
  daily: (h) => `0 ${h} * * *`,
  weekly: (h, d) => `0 ${h} * * ${d}`,
};

/** A routine that backs this bot up to the account's GitHub backup repo (Settings → Backups): memories, skills, trace. */
api.post('/bots/:id/routines/backup', async (c) => {
  const userId = c.get('user').id;
  const b = ownBot(userId, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const p = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, any>;
  const make = BACKUP_SCHEDULES[String(p.schedule)];
  if (!make) return c.json({ error: 'Pick hourly, daily or weekly.' }, 400);
  const hour = Number.isInteger(p.hour) && p.hour >= 0 && p.hour <= 23 ? p.hour : 2;
  const weekday = Number.isInteger(p.weekday) && p.weekday >= 0 && p.weekday <= 6 ? p.weekday : 0;
  const include = { memory: p.include?.memory !== false, skills: p.include?.skills !== false, trace: p.include?.trace !== false };
  if (!include.memory && !include.skills && !include.trace) return c.json({ error: 'Pick at least one of memories, skills or trace.' }, 400);
  const timezone = typeof p.timezone === 'string' && p.timezone.trim() ? p.timezone.trim().slice(0, 60) : 'UTC';
  const schedule = make(hour, weekday);
  try { new Cron(schedule, { paused: true, timezone }); } catch { return c.json({ error: 'That time zone is not valid.' }, 400); }
  const id = newId('rt');
  db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at,action) VALUES (?,?,?,?,?,?,1,?,?)')
    .run(id, b.id, 'Back up to GitHub', JSON.stringify(include), schedule, timezone, now(), 'github-backup');
  const r = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(id));
  scheduleRoutine(r);
  appendRow(b.id, 'event', { type: 'event', event: 'routine-created', text: `Routine created: ${r.name} · ${describeCron(schedule)}`, ref: id });
  hub.emit(userId, { type: 'routines', botId: b.id });
  return c.json({ routine: r });
});

/**
 * Sends a routine to other bots: each gets its own copy on the same schedule; `move` also removes it from this bot.
 * Routines that wait for an app event are not sent yet (their trigger lives with the app connection).
 */
api.post('/routines/:id/send', async (c) => {
  const userId = c.get('user').id;
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), userId) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  if (String(r.schedule).startsWith('event:')) return c.json({ error: 'A routine that waits for an app event cannot be sent to another bot yet.' }, 409);
  const p = ((await c.req.json().catch(() => null)) ?? {}) as { botIds?: unknown; move?: unknown };
  const targets = [...new Set(Array.isArray(p.botIds) ? p.botIds.map(String) : [])].filter((id) => id !== r.bot_id && ownBot(userId, id));
  if (!targets.length) return c.json({ error: 'Pick at least one other bot.' }, 400);
  const from = getBotRow(r.bot_id)?.name ?? 'another bot';
  for (const to of targets) {
    const id = newId('rt');
    db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at,action) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, to, r.name, r.prompt, r.schedule, r.timezone, r.enabled, now(), r.action ?? null);
    const copy = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(id));
    if (copy.enabled) scheduleRoutine(copy);
    appendRow(to, 'event', { type: 'event', event: 'routine-created', text: `Routine from ${from}: ${r.name} · ${copy.description}`, ref: id });
    hub.emit(userId, { type: 'routines', botId: to });
  }
  if (p.move === true) {
    unscheduleRoutine(r.id);
    db.prepare('DELETE FROM routines WHERE id=?').run(r.id);
    hub.emit(userId, { type: 'routines', botId: r.bot_id });
  }
  return c.json({ ok: true, sent: targets.length, moved: p.move === true });
});

// ---------- waiting work: what is queued behind each bot's current turn ----------

api.get('/waiting', (c) => {
  const ids = (db.prepare('SELECT id FROM bots WHERE user_id=?').all(c.get('user').id) as { id: string }[]).map((b) => b.id);
  return c.json({ waiting: ids.flatMap((id) => waitingFor(id)) });
});

const ownWaiting = (userId: string, id: string) => { const bot = waitingBot(id); return bot && ownBot(userId, bot) ? bot : null; };

api.delete('/waiting/:id', (c) => {
  if (!ownWaiting(c.get('user').id, c.req.param('id'))) return c.json({ error: 'That is no longer waiting: it has started or was already handled.' }, 404);
  return deleteWaiting(c.req.param('id')) ? c.json({ ok: true }) : c.json({ error: 'A Grok Bot job is cancelled from Grok Bot.' }, 409);
});

/** Sends a waiting item to other bots instead (one or more), to clear a bottleneck. */
api.post('/waiting/:id/send', async (c) => {
  const userId = c.get('user').id;
  if (!ownWaiting(userId, c.req.param('id'))) return c.json({ error: 'That is no longer waiting: it has started or was already handled.' }, 404);
  const p = ((await c.req.json().catch(() => null)) ?? {}) as { botIds?: unknown };
  const targets = [...new Set(Array.isArray(p.botIds) ? p.botIds.map(String) : [])].filter((id) => ownBot(userId, id));
  if (!targets.length) return c.json({ error: 'Pick at least one other bot.' }, 400);
  return handOffWaiting(c.req.param('id'), targets) ? c.json({ ok: true }) : c.json({ error: 'That cannot be sent to another bot.' }, 409);
});

api.patch('/routines/:id', async (c) => {
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  const { enabled } = await c.req.json<{ enabled: boolean }>();
  db.prepare('UPDATE routines SET enabled=? WHERE id=?').run(enabled ? 1 : 0, r.id);
  if (enabled && !r.enabled) clearFailures(r.id);
  const next = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(r.id));
  enabled ? scheduleRoutine(next) : unscheduleRoutine(r.id);
  hub.emit(c.get('user').id, { type: 'routines', botId: r.bot_id });
  return c.json({ routine: next });
});

api.post('/routines/:id/run', (c) => {
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  runRoutine(r.id);
  return c.json({ ok: true });
});

api.delete('/routines/:id', async (c) => {
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  unscheduleRoutine(r.id);
  await deleteEventTrigger(r.id);
  db.prepare('DELETE FROM routines WHERE id=?').run(r.id);
  hub.emit(c.get('user').id, { type: 'routines', botId: r.bot_id });
  return c.json({ ok: true });
});

api.get('/bots/:id/tasks', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ tasks: listTasks(b.id) }) : c.json({ error: 'not found' }, 404);
});

api.get('/tasks', (c) => {
  const rows = db.prepare('SELECT t.* FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE b.user_id=? ORDER BY t.updated_at DESC LIMIT 200').all(c.get('user').id) as any[];
  return c.json({ tasks: rows.map((r) => ({ id: r.id, botId: r.bot_id, title: r.title, state: r.state, note: r.note, updatedAt: r.updated_at })) });
});

api.get('/bots/:id/memories', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  return c.json({ memories: listMemories(b.id) });
});

api.delete('/memories/:id', (c) => {
  const botId = memoryBot(c.req.param('id'));
  if (!botId || !ownBot(c.get('user').id, botId)) return c.json({ error: 'not found' }, 404);
  deleteMemory(c.req.param('id'));
  return c.json({ ok: true });
});

// ---------- computer ----------

api.get('/computer', async (c) => c.json({ computer: await refreshComputer(c.get('user').id) }));

api.post('/computer/ensure', (c) => {
  const userId = c.get('user').id;
  ensureComputer(userId).catch((e) => console.warn('[computer] ensure failed', e.message));
  return c.json({ computer: computerState(userId) });
});

api.post('/computer/suspend', async (c) => {
  await suspendComputer(c.get('user').id);
  return c.json({ computer: computerState(c.get('user').id) });
});

// ---------- per-account boxes (operator only) ----------
// The computer's owner, signed in as themselves, sees and sets which Agent37 box each account (client) works on.
// These routes are the only place Agent37 is named to anybody; clients never reach them.
const boxOwner = (u: { id: string; actorId?: string }) => (u.actorId ?? u.id) === u.id && ownsComputer(u.id);

api.get('/computer/boxes', (c) => {
  if (!boxOwner(c.get('user'))) return c.json({ error: 'not found' }, 404);
  return c.json({ perAccount: perAccountBoxes(), provision: env.agent37Provision, template: env.agent37Template, accounts: perAccountBoxes() ? listBoxes() : [] });
});

api.put('/computer/boxes/:userId', async (c) => {
  if (!boxOwner(c.get('user'))) return c.json({ error: 'not found' }, 404);
  if (!perAccountBoxes()) return c.json({ error: 'boxes are per account only with COMPUTER_PROVIDER=agent37' }, 409);
  const body = await c.req.json<{ boxId?: unknown }>().catch(() => ({} as { boxId?: unknown }));
  const id = body.boxId === null ? null : typeof body.boxId === 'string' ? body.boxId.trim() : undefined;
  if (id === undefined) return c.json({ error: 'boxId: an instance id, or null to clear' }, 400);
  try {
    await assignBox(c.req.param('userId'), id);
  } catch (e: any) {
    if (e instanceof BoxAssignError) return c.json({ error: e.message }, e.status as 400);
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
  }
  return c.json({ ok: true, accounts: listBoxes() });
});

api.post('/computer/boxes/:userId/provision', async (c) => {
  if (!boxOwner(c.get('user'))) return c.json({ error: 'not found' }, 404);
  if (!perAccountBoxes()) return c.json({ error: 'boxes are per account only with COMPUTER_PROVIDER=agent37' }, 409);
  const userId = c.req.param('userId');
  try {
    checkBoxAccount(userId);
  } catch (e: any) {
    return c.json({ error: e.message }, (e instanceof BoxAssignError ? e.status : 400) as 400);
  }
  try {
    const boxId = await provisionBox(userId);
    return c.json({ ok: true, boxId, accounts: listBoxes() });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
  }
});

/** Where the viewer should open this bot's screen: null = this same host, else a direct address with a ticket. */
api.get('/bots/:id/screen-url', (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  if (!env.publicWsUrl) return c.json({ url: null });
  return c.json({ url: `${env.publicWsUrl}/api/bots/${b.id}/screen?ticket=${screenTicket(user.id, b.id)}` });
});

api.get('/bots/:id/screenshot', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const scr = db.prepare('SELECT screen_id FROM screens WHERE bot_id=?').get(b.id) as any;
  if (!env.orgoComputerId || computerState(user.id).status !== 'running' || !scr) return c.body(null, 204);
  try {
    const s = await orgo.screenshot(env.orgoComputerId, scr.screen_id);
    const b64 = s.image.replace(/^data:[^,]+,/, '');
    return c.body(Buffer.from(b64, 'base64'), 200, { 'Content-Type': s.mime_type ?? 'image/jpeg', 'Cache-Control': 'no-store' });
  } catch {
    return c.body(null, 204);
  }
});

// ---------- apps (Composio marketplace) ----------

api.get('/apps', async (c) => {
  const user = c.get('user');
  const search = (c.req.query('search') ?? '').toLowerCase();
  const category = c.req.query('category') ?? '';
  if (!composioEnabled()) return c.json({ apps: [], connected: [], connectedApps: [], categories: [], total: 0, disabled: COMPOSIO_OFF });
  const [all, connected] = await Promise.all([catalog(), connectedToolkits(user.id).catch(() => new Set<string>())]);
  let items: Toolkit[] = all.map((t) => ({ ...t, connected: connected.has(t.slug) }));
  if (search) items = items.filter((t) => t.name.toLowerCase().includes(search) || t.slug.includes(search) || t.description?.toLowerCase().includes(search));
  if (category) items = items.filter((t) => t.categories.some((x) => x.toLowerCase() === category.toLowerCase()));
  const categories = [...new Set(all.flatMap((t) => t.categories))].sort();
  const connectedApps = all.filter((t) => connected.has(t.slug)).map((t) => ({ ...t, connected: true }));
  return c.json({ apps: items.slice(0, appLimit(c.req.query('limit'))), connected: [...connected], connectedApps, categories, total: items.length });
});

api.post('/apps/:slug/connect', async (c) => {
  if (!composioEnabled()) return c.json({ error: COMPOSIO_OFF }, 503);
  const user = c.get('user');
  const slug = c.req.param('slug');
  const { botId, seq } = await c.req.json<{ botId?: string; seq?: number }>().catch(() => ({} as any));
  const cb = new URL(`${env.serverUrl}/api/apps/callback`);
  cb.searchParams.set('slug', slug);
  if (botId) cb.searchParams.set('bot', botId);
  if (seq) cb.searchParams.set('seq', String(seq));
  const r = await startConnect(user.id, slug, cb.toString());
  return c.json(r);
});

api.get('/apps/callback', async (c) => {
  const userId = userFromCookieHeader(c.req.header('cookie'))?.id ?? '';
  const slug = c.req.query('slug') ?? '';
  const botId = c.req.query('bot');
  const seq = Number(c.req.query('seq') ?? 0);
  const ok = c.req.query('status') !== 'failed';
  const userExists = db.prepare('SELECT 1 FROM users WHERE id=?').get(userId);
  if (userExists && ok) {
    const connected = await connectedToolkits(userId).catch(() => new Set<string>());
    if (connected.has(slug)) {
      hub.emit(userId, { type: 'connections' });
      if (botId && ownBot(userId, botId)) {
        const info = await toolkitInfo(slug);
        if (seq) {
          const row = getRow(botId, seq);
          if (row?.body.type === 'card' && row.body.card === 'connect') updateRow(botId, seq, { ...row.body, status: 'connected' });
        }
        enqueue(botId, { type: 'system', text: `The user connected ${info?.name ?? slug}. Continue with what you were doing.` });
      }
    }
  }
  return c.html(`<!doctype html><meta charset="utf-8"><title>Connected</title><body style="font-family:system-ui;padding:40px;text-align:center">${ok ? 'Connected. You can close this window.' : 'Connection failed.'}<script>try{window.opener&&window.opener.postMessage({type:'grokbot-connected',slug:${JSON.stringify(slug)},ok:${ok}},'*')}catch(e){};setTimeout(()=>window.close(),800)</script></body>`);
});

api.delete('/apps/:slug', async (c) => {
  if (!composioEnabled()) return c.json({ error: COMPOSIO_OFF }, 503);
  await disconnect(c.get('user').id, c.req.param('slug'));
  hub.emit(c.get('user').id, { type: 'connections' });
  return c.json({ ok: true });
});

api.get('/policies', (c) => c.json({ policies: db.prepare('SELECT tool, mode FROM policies WHERE user_id=?').all(c.get('user').id) }));

/**
 * Every tool a bot can call and what it is set to, for Settings → Permissions (tools.ts policyCatalog). Registered
 * before /policies/:tool so the literal path wins.
 */
api.get('/policies/catalog', (c) => c.json({ tools: policyCatalog(c.get('user').id) }));

const POLICY_MODES = new Set(['always_allow', 'needs_approval', 'blocked']);

/** Set one tool's mode. `reset` deletes the row, so the tool goes back to what it does by default. */
api.put('/policies/:tool', async (c) => {
  const userId = c.get('user').id;
  const tool = c.req.param('tool');
  const body = await c.req.json().catch(() => ({} as any));
  if (body?.mode === 'reset') {
    db.prepare('DELETE FROM policies WHERE user_id=? AND tool=?').run(userId, tool);
    return c.json({ ok: true, mode: null });
  }
  const mode = String(body?.mode ?? '');
  if (!POLICY_MODES.has(mode)) return c.json({ error: 'mode is always_allow, needs_approval, blocked or reset.' }, 400);
  const known = toolMap.has(tool) || /^COMPOSIO_REMOTE_(WORKBENCH|BASH_TOOL)$/.test(tool);
  if (!known) return c.json({ error: 'Unknown tool.' }, 404);
  db.prepare('INSERT INTO policies(user_id,tool,mode) VALUES (?,?,?) ON CONFLICT(user_id,tool) DO UPDATE SET mode=excluded.mode').run(userId, tool, mode);
  audit({ userId, actor: 'user', action: 'policy.set', target: tool, outcome: mode, span: null });
  return c.json({ ok: true, mode });
});

api.delete('/policies/:tool', (c) => {
  db.prepare('DELETE FROM policies WHERE user_id=? AND tool=?').run(c.get('user').id, c.req.param('tool'));
  return c.json({ ok: true });
});

api.route('/voice', voiceApi);
