import { Hono, type Context } from 'hono';
import { db, now } from './db.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { badJson } from './lib/http-errors.js';
import { optionalJsonBody } from './lib/json-body.js';
import { audit } from './lib/telemetry.js';
import { listMembers } from './team-members.js';
import { deleteEvidence, listEvidence, addEvidence, EVIDENCE_KINDS, EVIDENCE_LIMITS } from './board.js';
import { ProjectError } from './projects.js';
import { addEvalCase, createEvalSet, deleteEvalCase, deleteEvalSet, EvalError, getEvalSet, listEvalSets, startEvalRun, updateEvalSet } from './evals.js';
import { listSkillVersions, restoreSkillVersion, type SkillScope } from './skill-versions.js';
import { BoundaryError, deleteSpaceSecret, listSpaceApps, listSpaceSecrets, setSpaceApp, setSpaceSecret } from './space-secrets.js';
import { getSpace } from './spaces.js';
import { deleteLesson, distillLessons, listLessons, setLessonActive } from './learnings.js';
import { AccessError, budgetState, getLimit, listUsageHistory, memberCap, monthUsage, roleOf, setLimit, setMemberCap, setRole, type Role } from './access.js';
import { eraseTrace, exportTrace, getPrivacy, PrivacyError, setPrivacy } from './privacy.js';

/**
 * /api/pillars: the routes behind the Four Pillars page — evidence attached to cards, offline evals, skill
 * versions, a workspace's app allowlist and secrets, the corrections a bot has learned, who may do what and
 * what a workspace has spent, and what trace data is kept.
 *
 * Reading is open to any member; anything that changes records, money, roles or boundaries needs an editor,
 * which the owner and editors are. A viewer gets 403 with the reason.
 */
export const pillarsApi = new Hono<AuthVars>();
pillarsApi.use('*', requireUser);

/** Error -> response, for every handler here. */
async function run(c: Context<AuthVars>, fn: () => Response | Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (e: any) {
    if (e instanceof AccessError) return c.json({ error: e.message }, 403);
    if (e instanceof EvalError) return c.json({ error: e.message }, e.status);
    if (e instanceof ProjectError) return c.json({ error: e.message }, e.status);
    if (e instanceof PrivacyError) return c.json({ error: e.message }, 400);
    if (e instanceof BoundaryError) return c.json({ error: e.message }, e.status);
    if (e instanceof Error && /not found|gone/i.test(e.message)) return c.json({ error: e.message }, 404);
    throw e;
  }
}

/** The workspace (bot owner id) and the person typing, which can differ for a member. */
const who = (c: Context<AuthVars>) => {
  const u = c.get('user');
  return { ws: u.id, actor: u.actorId ?? u.id };
};

const editor = (c: Context<AuthVars>, what: string) => {
  const { ws, actor } = who(c);
  if (roleOf(ws, actor) === 'viewer') throw new AccessError(`A read-only member cannot ${what}.`);
  return { ws, actor };
};

const ownerOnly = (c: Context<AuthVars>) => {
  const { ws, actor } = who(c);
  if (roleOf(ws, actor) !== 'owner') throw new AccessError('Only the workspace owner can change this.');
  return { ws, actor };
};

// ---------- evidence on a card ----------

pillarsApi.get('/board/cards/:id/evidence', (c) => run(c, () => c.json({ evidence: listEvidence(who(c).ws, c.req.param('id')) })));

pillarsApi.post('/board/cards/:id/evidence', (c) => run(c, async () => {
  const { ws } = editor(c, 'attach evidence');
  const b = await optionalJsonBody(c);
  if (!b) return badJson(c);
  const e = addEvidence(ws, c.req.param('id'), b);
  audit({ userId: ws, actor: 'user', action: 'evidence.add', target: e.id, outcome: e.kind, span: null });
  return c.json({ evidence: e, kinds: EVIDENCE_KINDS, limits: EVIDENCE_LIMITS }, 201);
}));

pillarsApi.delete('/board/evidence/:id', (c) => run(c, () => {
  const { ws } = editor(c, 'remove evidence');
  return deleteEvidence(ws, c.req.param('id')) ? c.json({ ok: true }) : c.json({ error: 'Evidence not found.' }, 404);
}));

// ---------- evals (Agent Employee Training) ----------

pillarsApi.get('/evals', (c) => run(c, () => c.json({ sets: listEvalSets(who(c).ws, c.req.query('bot') || undefined) })));

pillarsApi.get('/evals/:id', (c) => run(c, () => c.json(getEvalSet(who(c).ws, c.req.param('id')))));

pillarsApi.post('/evals', (c) => run(c, async () => {
  const { ws } = editor(c, 'create an eval set');
  const b = await optionalJsonBody(c);
  if (!b) return badJson(c);
  return c.json({ set: createEvalSet(ws, b) }, 201);
}));

pillarsApi.patch('/evals/:id', (c) => run(c, async () => {
  const { ws } = editor(c, 'change an eval set');
  const b = await optionalJsonBody(c);
  if (!b) return badJson(c);
  return c.json({ set: updateEvalSet(ws, c.req.param('id'), b) });
}));

pillarsApi.delete('/evals/:id', (c) => run(c, () => {
  const { ws } = editor(c, 'delete an eval set');
  return deleteEvalSet(ws, c.req.param('id')) ? c.json({ ok: true }) : c.json({ error: 'Eval set not found.' }, 404);
}));

pillarsApi.post('/evals/:id/cases', (c) => run(c, async () => {
  const { ws } = editor(c, 'add a test case');
  const b = await optionalJsonBody(c);
  if (!b) return badJson(c);
  return c.json({ case: addEvalCase(ws, c.req.param('id'), b) }, 201);
}));

pillarsApi.delete('/evals/cases/:caseId', (c) => run(c, () => {
  const { ws } = editor(c, 'remove a test case');
  return deleteEvalCase(ws, c.req.param('caseId')) ? c.json({ ok: true }) : c.json({ error: 'Test case not found.' }, 404);
}));

pillarsApi.post('/evals/:id/run', (c) => run(c, () => {
  const { ws, actor } = editor(c, 'run an eval');
  const r = startEvalRun(ws, c.req.param('id'));
  audit({ userId: ws, actor: 'user', action: 'eval.run', target: r.id, outcome: String(r.total), detail: { setId: r.setId }, span: null });
  return c.json({ run: r }, 202);
}));

// ---------- skill versions (Skill Studio) ----------

const scopes: SkillScope[] = ['bot', 'project'];

pillarsApi.get('/skills/:scope/:skillId/versions', (c) => run(c, () => {
  const scope = c.req.param('scope') as SkillScope;
  if (!scopes.includes(scope)) return c.json({ error: 'scope is bot or project.' }, 400);
  return c.json({ versions: listSkillVersions(who(c).ws, scope, c.req.param('skillId')) });
}));

pillarsApi.post('/skills/versions/:versionId/restore', (c) => run(c, () => {
  const { ws, actor } = editor(c, 'restore a skill version');
  const r = restoreSkillVersion(ws, c.req.param('versionId'));
  audit({ userId: ws, actor: 'user', action: 'skill.restore', target: r.skillId, outcome: r.scope, span: null });
  return c.json({ skill: r });
}));

// ---------- a workspace's app allowlist and secrets (Boundaries) ----------

const ownSpace = (c: Context<AuthVars>, id: string) => {
  const space = getSpace(who(c).ws, id);
  if (!space) throw new Error('Workspace not found.');
  return space;
};

pillarsApi.get('/spaces/:id/apps', (c) => run(c, () => {
  const space = ownSpace(c, c.req.param('id'));
  return c.json({ apps: listSpaceApps(who(c).ws, space.id) });
}));

/** Turn one app on or off for this workspace's bots. An empty list means every app is allowed. */
pillarsApi.put('/spaces/:id/apps', (c) => run(c, async () => {
  const { ws } = editor(c, 'change an app allowlist');
  const space = ownSpace(c, c.req.param('id'));
  const b = await optionalJsonBody(c);
  if (!b) return badJson(c);
  const on = b.enabled !== false;
  const apps = setSpaceApp(ws, space.id, b.slug, on);
  audit({ userId: ws, actor: 'user', action: 'space.app', target: space.id, outcome: `${on ? 'allow' : 'deny'} ${String(b.slug)}`, span: null });
  return c.json({ apps });
}));

pillarsApi.get('/spaces/:id/secrets', (c) => run(c, () => {
  const space = ownSpace(c, c.req.param('id'));
  return c.json({ secrets: listSpaceSecrets(who(c).ws, space.id) });
}));

pillarsApi.post('/spaces/:id/secrets', (c) => run(c, async () => {
  const { ws } = editor(c, 'store a secret');
  const space = ownSpace(c, c.req.param('id'));
  const b = await optionalJsonBody(c);
  if (!b) return badJson(c);
  const s = setSpaceSecret(ws, space.id, b);
  audit({ userId: ws, actor: 'user', action: 'space.secret.set', target: space.id, outcome: s.name, span: null });
  return c.json({ secret: s }, 201);
}));

/** The id comes from the list, so a name is never in a URL. Only the owner and editors see it. */
pillarsApi.delete('/spaces/:id/secrets/:secretId', (c) => run(c, () => {
  const { ws } = editor(c, 'delete a secret');
  const space = ownSpace(c, c.req.param('id'));
  const ok = deleteSpaceSecret(ws, space.id, c.req.param('secretId'));
  if (ok) audit({ userId: ws, actor: 'user', action: 'space.secret.delete', target: space.id, span: null });
  return ok ? c.json({ ok: true }) : c.json({ error: 'Secret not found.' }, 404);
}));

// ---------- corrections a bot has learned (Performance) ----------

pillarsApi.get('/bots/:id/lessons', (c) => run(c, () => c.json({ lessons: listLessons(who(c).ws, c.req.param('id'), c.req.query('active') === 'on') })));

pillarsApi.patch('/lessons/:id', (c) => run(c, async () => {
  const { ws } = editor(c, 'change a correction');
  const b = await optionalJsonBody(c);
  if (!b) return badJson(c);
  const l = setLessonActive(ws, c.req.param('id'), b.active !== false);
  return l ? c.json({ lesson: l }) : c.json({ error: 'Correction not found.' }, 404);
}));

pillarsApi.delete('/lessons/:id', (c) => run(c, () => {
  const { ws } = editor(c, 'delete a correction');
  return deleteLesson(ws, c.req.param('id')) ? c.json({ ok: true }) : c.json({ error: 'Correction not found.' }, 404);
}));

/** Fold recent send-back reasons into rules; they land switched off for a person to accept. */
pillarsApi.post('/bots/:id/lessons/distill', (c) => run(c, async () => {
  const { ws } = editor(c, 'distill corrections');
  const days = Math.min(365, Math.max(1, Number(c.req.query('days') ?? 30) || 30));
  const lessons = await distillLessons(ws, c.req.param('id'), days);
  return c.json({ lessons, note: lessons.length ? 'Rules were added switched off. Turn on the ones that read right.' : 'Not enough send-back reasons yet (three or more).' });
}));

// ---------- roles and spending (Access) ----------

pillarsApi.get('/access', (c) => run(c, () => {
  const { ws, actor } = who(c);
  const roles = new Map<string, Role>();
  const members = listMembers(db, ws).map((m) => {
    const role = roleOf(ws, m.id);
    roles.set(m.id, role);
    return { ...m, role, capUsd: memberCap(ws, m.id) };
  });
  return c.json({
    role: roleOf(ws, actor),
    members,
    limit: getLimit(ws),
    budget: budgetState(ws),
    usage: monthUsage(ws),
  });
}));

pillarsApi.put('/members/:id/role', (c) => run(c, async () => {
  const { ws } = ownerOnly(c);
  const b = await optionalJsonBody(c);
  if (!b) return badJson(c);
  setRole(ws, c.req.param('id'), String(b.role ?? ''));
  audit({ userId: ws, actor: 'user', action: 'member.role', target: c.req.param('id'), outcome: String(b.role), span: null });
  return c.json({ ok: true });
}));

pillarsApi.put('/members/:id/cap', (c) => run(c, async () => {
  const { ws } = ownerOnly(c);
  const b = await optionalJsonBody(c);
  if (!b) return badJson(c);
  const cap = b.monthlyUsd === null || b.monthlyUsd === '' ? null : Number(b.monthlyUsd);
  setMemberCap(ws, c.req.param('id'), cap);
  return c.json({ ok: true, monthlyUsd: cap });
}));

/** 0 means no limit. Automatic turns stop once it is reached; a person can still talk to their bots. */
pillarsApi.put('/access/limit', (c) => run(c, async () => {
  const { ws } = ownerOnly(c);
  const b = await optionalJsonBody(c);
  if (!b) return badJson(c);
  const limit = setLimit(ws, Number(b.monthlyUsd ?? 0), b.alertAt === undefined ? undefined : Number(b.alertAt));
  audit({ userId: ws, actor: 'user', action: 'spend.limit', target: ws, outcome: String(limit.monthlyUsd), span: null });
  return c.json({ limit, budget: budgetState(ws) });
}));

/** Daily spend for the last N days, for a small chart. */
pillarsApi.get('/access/usage', (c) => run(c, () => {
  const days = Math.min(180, Math.max(1, Number(c.req.query('days') ?? 30) || 30));
  return c.json({ days, daily: listUsageHistory(who(c).ws, days) });
}));

// ---------- what is kept (Privacy) ----------

pillarsApi.get('/privacy', (c) => run(c, () => c.json({ privacy: getPrivacy(who(c).ws) })));

pillarsApi.put('/privacy', (c) => run(c, async () => {
  const { ws } = ownerOnly(c);
  const b = await optionalJsonBody(c);
  if (!b) return badJson(c);
  const privacy = setPrivacy(ws, { traceMode: b.traceMode as string | undefined, retentionDays: b.retentionDays === undefined ? undefined : Number(b.retentionDays) });
  audit({ userId: ws, actor: 'user', action: 'privacy.set', target: ws, outcome: `${privacy.traceMode}/${privacy.retentionDays}d`, span: null });
  return c.json({ privacy });
}));

/** Every trace row held for the workspace, as a JSON download. */
pillarsApi.get('/privacy/export', (c) => run(c, () => {
  const { ws } = ownerOnly(c);
  const doc = exportTrace(ws);
  c.header('content-disposition', `attachment; filename="bot-hq-trace-${new Date(now()).toISOString().slice(0, 10)}.json"`);
  return c.json(doc);
}));

/**
 * Erase trace rows, older than `before` (or all of them). Needs confirm: 'erase'. Only the audit trace goes;
 * conversations, tasks, cards and bots stay.
 */
pillarsApi.post('/privacy/erase', (c) => run(c, async () => {
  const { ws } = ownerOnly(c);
  const b = await optionalJsonBody(c);
  if (!b) return badJson(c);
  const before = Number(b.before ?? 0);
  const r = eraseTrace(ws, Number.isFinite(before) ? before : 0, String(b.confirm ?? ''));
  if (r.deleted) audit({ userId: ws, actor: 'user', action: 'privacy.erase', target: ws, outcome: String(r.deleted), span: null });
  return c.json(r);
}));
