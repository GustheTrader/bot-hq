import { Hono } from 'hono';
import { db } from './db.js';
import { hub } from './lib/hub.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { markStopping } from './lib/stopping.js';
import { ownsComputer } from './computer-owner.js';
import { profile } from './profile.js';
import { parseServicesIn, shutdownBackstopMs, Supervisor, SupervisorBusyError } from './supervisor.js';

/**
 * Bot HQ's side of the service supervisor (supervisor.ts): starts it from SERVICES, stops it cleanly on SIGTERM and
 * SIGINT, and shows it to the computer's owner in GnoesisWork → All work (GET /api/services). With SERVICES unset none of this
 * does anything: no process, no signal handler, and the route answers { enabled: false }.
 */

let sup: Supervisor | null = null;
let startError: string | null = null;

export const supervisor = () => sup;

/** The owner of the bots' computer (its primary bot), signed in as themselves, not as a team member in their workspace. */
const ownerOnly = (u: { id: string; actorId?: string }) => (u.actorId ?? u.id) === u.id && ownsComputer(u.id);
const ownerId = () => (db.prepare("SELECT user_id FROM bots WHERE engine='primary' LIMIT 1").get() as { user_id: string } | undefined)?.user_id ?? null;

export function startServices(e: Record<string, string | undefined> = process.env): Supervisor | null {
  const defs = parseServicesIn(e); // already validated when the profile loaded
  if (!defs.length) return null;
  if (e.GROKBOT_NO_SCHEDULER === '1') {
    console.log('[services] not starting the supervised services on this extra server (GROKBOT_NO_SCHEDULER=1)');
    return null;
  }
  sup = new Supervisor(defs, { dir: profile.paths.services, watchdog: true });
  // The web app refreshes its Services panel on this event (owner only).
  const tell = () => { const id = ownerId(); if (id) hub.emit(id, { type: 'services' }); };
  sup.on('change', tell);
  sup.on('event', tell);
  sup.start().then(
    () => console.log(`[services] supervising ${defs.map((d) => d.name).join(', ')} (logs in ${profile.paths.services})`),
    (err) => {
      startError = err instanceof SupervisorBusyError ? `Not started: ${err.message}.` : `Could not start: ${err?.message ?? err}`;
      console.error(`[services] ${startError}`);
      sup = null;
    },
  );
  // A restart (auto-deploy's supervisorctl restart, docker stop) stops the children cleanly first. They start again
  // with the new server. Without services the default handlers stay in place.
  let stopping = false;
  const shutdown = (sig: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    markStopping();
    console.log(`[services] ${sig}: stopping supervised services`);
    const s = sup;
    // Never hang a deploy: every child gets SIGKILL after its grace period, so this always finishes. The backstop
    // waits past the longest grace, so no service's clean shutdown is cut short by Bot HQ exiting first.
    setTimeout(() => process.exit(0), shutdownBackstopMs(defs)).unref();
    (s ? s.stop() : Promise.resolve()).finally(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  return sup;
}

export const servicesApi = new Hono<AuthVars>();
servicesApi.use('*', requireUser);

servicesApi.get('/', (c) => {
  if (!ownerOnly(c.get('user'))) return c.json({ error: 'Only the owner of the Bots’ computer sees its services.' }, 403);
  if (!sup) return c.json({ enabled: !!startError, error: startError, services: [], events: [] });
  return c.json({ enabled: true, error: null, services: sup.status(), events: sup.recentEvents(20), now: Date.now() });
});

servicesApi.post('/:name/restart', async (c) => {
  if (!ownerOnly(c.get('user'))) return c.json({ error: 'Only the owner of the Bots’ computer restarts its services.' }, 403);
  if (!sup) return c.json({ error: 'No services are supervised here.' }, 404);
  const name = c.req.param('name');
  const s = sup.status().find((x) => x.name === name);
  if (!s) return c.json({ error: 'No such service.' }, 404);
  if (!s.managed) return c.json({ error: `${s.label} runs elsewhere; it is only watched here.` }, 409);
  // Answer once the old process is stopped (up to its stopGraceMs), so the panel's reload shows the restart.
  await sup.restart(name);
  return c.json({ ok: true });
});

/**
 * One combined health answer for every supervised service (LC-04), for a container health check or a monitor:
 * 200 when all are up, 503 otherwise. Names and states only, so it is public like /api/health: why the supervisor did
 * not start (a data folder path, another server's pid) is for the owner, on GET /api/services.
 */
export function servicesHealth(s: Supervisor | null = sup, err: string | null = startError): { status: 200 | 503; body: unknown } {
  if (!s) return { status: err ? 503 : 200, body: { ok: !err, supervised: false, services: [] } };
  const h = s.healthSummary();
  return { status: h.ok ? 200 : 503, body: { ...h, supervised: true } };
}
