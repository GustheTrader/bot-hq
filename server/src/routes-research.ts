import { Hono, type Context } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import { researchAllowed, researchSourcesReady, usageSummary } from './research.js';
import { cancelRun, listRuns, pauseRun, resumeRun, runDetail, RunError, startRun } from './research-runs.js';

/** /api/research: the Research Lab page. Only accounts allowed to spend this computer's research credits. */
export const researchApi = new Hono<AuthVars>();
researchApi.use('*', requireUser);

researchApi.get('/status', (c) => {
  const id = c.get('user').id;
  const allowed = researchAllowed(id);
  return c.json({ allowed, sources: allowed ? researchSourcesReady() : null, usage: allowed ? usageSummary(id) : [] });
});

researchApi.use('*', async (c, next) => {
  if (!researchAllowed(c.get('user').id)) return c.json({ error: 'The Research Lab is not available on this account.' }, 403);
  await next();
});

const guard = async (c: Context<AuthVars>, f: () => Response | Promise<Response>) => {
  try { return await f(); } catch (e) {
    if (e instanceof RunError) return c.json({ error: e.message }, e.status);
    throw e;
  }
};

researchApi.get('/runs', (c) => c.json({ runs: listRuns(c.get('user').id) }));
researchApi.post('/runs', (c) => guard(c, async () => {
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  return c.json({ run: startRun(c.get('user').id, String(b.botId ?? ''), String(b.question ?? ''), Number(b.budget) || undefined) }, 201);
}));
researchApi.get('/runs/:id', (c) => {
  const d = runDetail(c.get('user').id, c.req.param('id'));
  return d ? c.json(d) : c.json({ error: 'Run not found.' }, 404);
});
researchApi.post('/runs/:id/cancel', (c) => guard(c, () => c.json({ run: cancelRun(c.get('user').id, c.req.param('id')) })));
researchApi.post('/runs/:id/pause', (c) => guard(c, () => c.json({ run: pauseRun(c.get('user').id, c.req.param('id')) })));
researchApi.post('/runs/:id/resume', (c) => guard(c, () => c.json({ run: resumeRun(c.get('user').id, c.req.param('id')) })));
