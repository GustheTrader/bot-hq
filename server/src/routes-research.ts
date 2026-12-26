import { Hono, type Context } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import { researchAllowedFor, researchSourcesReady, usageSummary } from './research.js';
import { ownsComputer } from './computer-owner.js';
import { lostassetsEnabled, mayOpenLostassets } from './lostassets.js';
import { activeProfile, baseProfile, cancelExperiment, experimentDetail, isSuite, listExperiments, promoteExperiment, resumeExperiment, revertProfile, RsiError, startExperiment, type SuiteId } from './research-rsi.js';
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
// The heirs suite writes the prompt the Lost Assets CRM searches with, so only people who may open that can use it. They
// need the Research Lab as well (checked above): an experiment spends this computer's model allowance.
const heirsAllowed = (c: Context<AuthVars>) => { const u = c.get('user'); return lostassetsEnabled() && ownsComputer(u.id) && mayOpenLostassets(u.actorId ?? u.id); };
function suiteOf(c: Context<AuthVars>, value: unknown): SuiteId {
  const suite = value ?? 'research';
  if (!isSuite(suite)) throw new RsiError('Unknown suite.');
  if (suite === 'heirs' && !heirsAllowed(c)) throw new RsiError('Heir research belongs to Lost Assets, which this account can’t open.', 403);
  return suite;
}
/** An experiment of a suite this person may use, or an error. */
const mine = (c: Context<AuthVars>) => {
  const d = experimentDetail(c.get('user').id, c.req.param('id') ?? '');
  if (!d) throw new RsiError('Experiment not found.', 404);
  suiteOf(c, d.experiment.suite);
  return d;
};
researchApi.get('/profile', (c) => guard(c, () => { const suite = suiteOf(c, c.req.query('suite')); return c.json({ ...activeProfile(c.get('user').id, suite), base: baseProfile(suite) }); }));
researchApi.post('/profile/revert', (c) => guard(c, () => c.json(revertProfile(c.get('user').id, suiteOf(c, c.req.query('suite'))))));
researchApi.get('/rsi', (c) => {
  const suites: SuiteId[] = heirsAllowed(c) ? ['research', 'heirs'] : ['research'];
  return c.json({ suites, experiments: suites.flatMap((s) => listExperiments(c.get('user').id, 20, s)).sort((a, b) => b.created_at - a.created_at) });
});
researchApi.post('/rsi', (c) => guard(c, async () => {
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  return c.json({ experiment: startExperiment(c.get('user').id, b.botId ? String(b.botId) : null, { rounds: Number(b.rounds) || undefined, trials: Number(b.trials) || undefined, tokens: Number(b.tokens) || undefined, suite: suiteOf(c, b.suite) }) }, 201);
}));
researchApi.get('/rsi/:id', (c) => guard(c, () => c.json(mine(c))));
researchApi.post('/rsi/:id/cancel', (c) => guard(c, () => { mine(c); return c.json({ experiment: cancelExperiment(c.get('user').id, c.req.param('id')) }); }));
researchApi.post('/rsi/:id/resume', (c) => guard(c, async () => {
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  mine(c);
  return c.json({ experiment: resumeExperiment(c.get('user').id, c.req.param('id'), Number(b.tokens) || 0) });
}));
researchApi.post('/rsi/:id/promote', (c) => guard(c, async () => { mine(c); return c.json(await promoteExperiment(c.get('user').id, c.req.param('id'))); }));
