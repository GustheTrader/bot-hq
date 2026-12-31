import fs from 'node:fs';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { openApprovals } from './agent/loop.js';
import { ownsComputer } from './computer-owner.js';
import { DurableError } from './pi-durable.js';
import { GateError, listGate, pauseJob, resumeJob, stopGateJob, type GateJob } from './job-gate.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { profile } from './profile.js';

/** /api/gate: the Jobs page under Bot Central: every job, what waits for a yes, and a deploy that is held. */
export const gateApi = new Hono<AuthVars>();
gateApi.use('*', requireUser);

/** A deploy waiting for memory (scripts/auto-deploy.mjs). */
export function heldDeploy(dir = profile.paths.deploy): { detail: string; at: string } | null {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    return s?.result === 'held' ? { detail: String(s.detail ?? ''), at: String(s.at ?? '') } : null;
  } catch { return null; }
}

gateApi.get('/', (c) => {
  const u = c.get('user');
  return c.json({ ...listGate(u.id), approvals: openApprovals(u.id), deploy: ownsComputer(u.id) ? heldDeploy() : null, mayAllow: (u.actorId ?? u.id) === u.id });
});

const act = async (c: Context<AuthVars>, f: (userId: string, id: string) => GateJob | Promise<GateJob>) => {
  try { return c.json({ job: await f(c.get('user').id, c.req.param('id')!) }); } catch (e) {
    if (e instanceof GateError || e instanceof DurableError) return c.json({ error: e.message }, e.status);
    throw e;
  }
};
gateApi.post('/jobs/:id/pause', (c) => act(c, pauseJob));
gateApi.post('/jobs/:id/resume', (c) => act(c, resumeJob));
gateApi.post('/jobs/:id/stop', (c) => act(c, stopGateJob));
