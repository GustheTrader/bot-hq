import { Hono, type Context } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import { researchAllowedFor, researchSourcesReady, usageSummary } from './research.js';
import { activeProfile, BASE_PROFILE, cancelExperiment, experimentDetail, listExperiments, promoteExperiment, resumeExperiment, revertProfile, RsiError, startExperiment } from './research-rsi.js';
import { approvePlan, cancelRun, extendRun, finishNow, listRuns, pauseRun, resumeRun, runDetail, RunError, startRun } from './research-runs.js';

/** /api/research: the Research Lab page. Only accounts allowed to spend this computer's research credits. */
export const researchApi = new Hono<AuthVars>();
researchApi.use('*', requireUser);

researchApi.get('/status', (c) => {
  const id = c.get('user').id;
  const allowed = researchAllowedFor(c.get('user'));
  return c.json({ allowed, sources: allowed ? researchSourcesReady() : null, usage: allowed ? usageSummary(id) : [] });
});

researchApi.use('*', async (c, next) => {
  if (!researchAllowedFor(c.get('user'))) return c.json({ error: 'The Research Lab is not available on this account.' }, 403);
  await next();
});

const guard = async (c: Context<AuthVars>, f: () => Response | Promise<Response>) => {
  try { return await f(); } catch (e) {
    if (e instanceof RunError || e instanceof RsiError) return c.json({ error: e.message }, e.status);
    throw e;
  }
};

researchApi.get('/runs', (c) => c.json({ runs: listRuns(c.get('user').id) }));
researchApi.post('/runs', (c) => guard(c, async () => {
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const opts = { budget: Number(b.budget) || undefined, rounds: Number(b.rounds) || undefined, minutes: Number(b.minutes) || undefined, tokens: Number(b.tokens) || undefined, approvePlan: b.approvePlan === true };
  return c.json({ run: startRun(c.get('user').id, String(b.botId ?? ''), String(b.question ?? ''), opts) }, 201);
}));
researchApi.get('/runs/:id', (c) => {
  const d = runDetail(c.get('user').id, c.req.param('id'));
  return d ? c.json(d) : c.json({ error: 'Run not found.' }, 404);
});
researchApi.post('/runs/:id/cancel', (c) => guard(c, () => c.json({ run: cancelRun(c.get('user').id, c.req.param('id')) })));
researchApi.post('/runs/:id/pause', (c) => guard(c, () => c.json({ run: pauseRun(c.get('user').id, c.req.param('id')) })));
researchApi.post('/runs/:id/resume', (c) => guard(c, () => c.json({ run: resumeRun(c.get('user').id, c.req.param('id')) })));
researchApi.post('/runs/:id/approve', (c) => guard(c, async () => {
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  return c.json({ run: approvePlan(c.get('user').id, c.req.param('id'), { sub_questions: b.sub_questions, paper_queries: b.paper_queries, web_queries: b.web_queries }) });
}));
researchApi.post('/runs/:id/extend', (c) => guard(c, async () => {
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  return c.json({ run: extendRun(c.get('user').id, c.req.param('id'), { calls: b.calls, tokens: b.tokens, minutes: b.minutes }) });
}));
researchApi.post('/runs/:id/finish', (c) => guard(c, () => c.json({ run: finishNow(c.get('user').id, c.req.param('id')) })));

// Level 4: the RSI lab. Promotion is only here, for a person; no bot tool can promote.
researchApi.get('/profile', (c) => c.json({ ...activeProfile(c.get('user').id), base: BASE_PROFILE }));
researchApi.post('/profile/revert', (c) => c.json(revertProfile(c.get('user').id)));
researchApi.get('/rsi', (c) => c.json({ experiments: listExperiments(c.get('user').id) }));
researchApi.post('/rsi', (c) => guard(c, async () => {
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  return c.json({ experiment: startExperiment(c.get('user').id, b.botId ? String(b.botId) : null, { rounds: Number(b.rounds) || undefined, trials: Number(b.trials) || undefined, tokens: Number(b.tokens) || undefined }) }, 201);
}));
researchApi.get('/rsi/:id', (c) => {
  const d = experimentDetail(c.get('user').id, c.req.param('id'));
  return d ? c.json(d) : c.json({ error: 'Experiment not found.' }, 404);
});
researchApi.post('/rsi/:id/cancel', (c) => guard(c, () => c.json({ experiment: cancelExperiment(c.get('user').id, c.req.param('id')) })));
researchApi.post('/rsi/:id/resume', (c) => guard(c, async () => {
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  return c.json({ experiment: resumeExperiment(c.get('user').id, c.req.param('id'), Number(b.tokens) || 0) });
}));
researchApi.post('/rsi/:id/promote', (c) => guard(c, async () => c.json(await promoteExperiment(c.get('user').id, c.req.param('id')))));
