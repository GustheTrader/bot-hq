// Must stay the first import: loads the runtime profile (config.json), then refuses to start on test-only switches or an unsafe bridge listener.
import './grok-guard.js';
// Second: starts the trace exporter (when configured) before anything records a span.
import { startAuditPrune } from './lib/telemetry.js';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import fs from 'node:fs';
import path from 'node:path';
import type { Server } from 'node:http';
import { env } from './env.js';
import { movedDataNotice } from './profile.js';
import { startActivityFile } from './activity.js';
import { api } from './routes.js';
import { attachVncRelay } from './vnc.js';
import { appForHost, attachCodeSockets, codeApi, handleCodeApp } from './code-apps.js';
import { attachLivekitRelay, proxyLivekit } from './livekit-proxy.js';
import { a2uiApi, attachA2uiRelay } from './a2ui-relay.js';
import { initRoutines } from './routines.js';
import { initTriggers } from './triggers.js';
import { initProactive } from './proactive.js';
import { initSubagents } from './agent/subagents.js';
import { initRooms } from './agent/rooms.js';
import { checkinsApi } from './routes-proactive.js';
import { roomsApi } from './routes-rooms.js';
import { zulipApi } from './routes-zulip.js';
import { startZulipBridge } from './zulip.js';
import { revoptApi } from './routes-revopt.js';
import { projectsApi } from './routes-projects.js';
import { boardApi } from './routes-board.js';
import { githubPrApi } from './routes-github-pr.js';
import { researchApi } from './routes-research.js';
import { startRsiRunner } from './research-rsi.js';
import { startResearchRunner } from './research-runs.js';
import { startLostassetsResearch } from './lostassets-research.js';
import { backupsApi } from './routes-backups.js';
import { avatarsApi, personasApi } from './routes-avatars.js';
import { startBackupSchedules } from './github-backup.js';
import { spacesApi } from './routes-spaces.js';
import { launchApi } from './routes-launch.js';
import { enqueue, expireStaleApprovals } from './agent/loop.js';
import { restorePendingQuestions } from './store.js';
import { desSelfTest } from './lib/des.js';
import { handleApiError } from './lib/http-errors.js';
import { observeJsonBody } from './lib/json-body.js';
import { configApi } from './routes-config.js';
import { grokPanelApi } from './routes-grok-panel.js';
import { startIdleWatcher } from './idle.js';
import { workspaceApi } from './routes-workspace.js';
import { startScreenSleeper } from './screen-sleep.js';
import { mcpApi } from './mcp.js';
import { auditApi } from './routes-audit.js';
import { pillarsApi } from './routes-pillars.js';
import { credentialsApi } from './routes-credentials.js';
import { initEngines } from './engine.js';
import { grokCentralApi } from './routes-grok-central.js';
import { hermesPiApi } from './routes-pi-durable.js';
import { startPiDurable } from './pi-durable.js';
import { startGateHook } from './gate-hook.js';
import { recoverGate } from './job-gate.js';
import { gateApi } from './routes-gate.js';
import { startGrokBridge } from './routes-grok.js';
import { recoverGrokJobs, startGrokSweep } from './grok-jobs.js';
import { startGrokCallbacks } from './grok-notify.js';
import { proxyBuildflow, proxyField } from './buildflow.js';
import { proxyHomeservice } from './homeservice.js';
import { lostassetsAccess, proxyLostassets } from './lostassets.js';
import { openskyState } from './opensky.js';
import { lostassetsAgents, lostassetsHandOff } from './lostassets-agents.js';
import { appHostFor, appHostForPath, handleAppHost, redirectToAppHost } from './app-hosts.js';
import { initObsidian, startObsidianSync } from './obsidian.js';
import { startMemoryRetry } from './memory-banks.js';
import { startLeadsMirrorRetryLive } from './leads-crm.js';
import { servicesApi, servicesHealth, startServices } from './routes-services.js';

if (!desSelfTest()) throw new Error('DES self-test failed');
initSubagents();
initRooms();
// Team chat in Zulip (ZULIP_URL etc.): mirrors Bots' team posts out and people's Zulip messages in. No-op if unset.
// Every server mirrors its Bots' posts out; only the scheduler server listens, so nothing is dispatched twice.
startZulipBridge(undefined, { listen: process.env.GROKBOT_NO_SCHEDULER !== '1' });
initObsidian();
// Approvals wait in memory; whatever was still open when the last process stopped can no longer be answered.
expireStaleApprovals();
if (process.env.GROKBOT_NO_SCHEDULER !== '1') recoverGate();
// Questions a bot asked (ask_user) stay answerable across a restart, so bring back their "needs you" state.
restorePendingQuestions();

const app = new Hono();
app.onError(handleApiError);
// The Code tab's tools (T3, OpenCode, herdr) on their own subdomains: those hosts never reach Bot HQ's routes (see code-apps.ts).
app.use('*', async (c, next) => {
  const tool = appForHost(c.req.header('x-forwarded-host'), c.req.header('host'));
  return tool ? handleCodeApp(c, tool) : next();
});
// Build-flow and Home Service on origins of their own (BUILDFLOW_ORIGIN, HOMESERVICE_ORIGIN; see app-hosts.ts):
// their hosts reach only those apps, and the old paths on this address send the browser there.
app.use('*', async (c, next) => {
  const own = appHostFor(c.req.header('x-forwarded-host'), c.req.header('host'));
  if (own) return handleAppHost(c, own);
  const moved = appHostForPath(new URL(c.req.url).pathname);
  return moved ? redirectToAppHost(c, moved) : next();
});
// Read every JSON body once, before a handler can throw over it or swallow the failure: that verdict is what
// tells a client mistake (400) from a real fault (500). See lib/json-body.ts. After the host dispatch above, so a
// Code app or app host gets its requests exactly as sent, /api paths included.
app.use('*', observeJsonBody);
app.get('/api/health', (c) => c.json({ ok: true, engine: 'hermes' }));
// Every supervised service at once (LC-04): 200 when all are up (or none are supervised), 503 otherwise.
app.get('/api/health/services', (c) => { const h = servicesHealth(); return c.json(h.body, h.status); });
// Integrations never live on the main (publicly forwarded) port; the Grok bridge has its own loopback listener.
app.all('/api/integrations/*', (c) => c.json({ error: 'not found' }, 404));
// The app's tools for the agent engines (MCP).
// Build-flow (internal construction app), behind Bot HQ's sign-in except its public client portal.
app.all('/buildflow', (c) => c.redirect('/buildflow/'));
app.all('/buildflow/*', (c) => proxyBuildflow(c));
// The crew's phone app: public, signs in to Build-flow itself (see buildflow.ts).
app.all('/field', (c) => proxyField(c));
app.all('/field/*', (c) => proxyField(c));
// Home Service Team (Sierra Home Pros operations), a Build-flow sub page behind Bot HQ's sign-in (see homeservice.ts).
app.all('/homeservice', (c) => c.redirect(`/homeservice/${new URL(c.req.url).search}`));
app.all('/homeservice/*', (c) => proxyHomeservice(c));
// Lost Assets (asset recovery dashboard and property records), for the owner and allowed accounts only (see lostassets.ts).
app.all('/lostassets', (c) => c.redirect('/lostassets/'));
app.all('/lostassets/*', (c) => proxyLostassets(c));
app.get('/api/lostassets/access', lostassetsAccess);
// OpenSky (desktop agent): what its page shows; the bots' tool is in agent/tools.ts (see opensky.ts).
app.get('/api/opensky', openskyState);
app.get('/api/lostassets/agents', lostassetsAgents);
app.post('/api/lostassets/assignments/:id/hand-off', lostassetsHandOff);
// Self-hosted voice: the LiveKit server's signaling, when it listens on loopback only (see livekit-proxy.ts).
app.all('/livekit', (c) => proxyLivekit(c));
app.all('/livekit/*', (c) => proxyLivekit(c));
app.route('/mcp', mcpApi);
app.route('/api/checkins', checkinsApi);
app.route('/api/rooms', roomsApi);
app.route('/api/zulip', zulipApi);
app.route('/api/revopt', revoptApi);
app.route('/api/projects', projectsApi);
app.route('/api/board', boardApi);
app.route('/api/github-pr', githubPrApi);
app.route('/api/research', researchApi);
app.route('/api/backups', backupsApi);
app.route('/api/avatars', avatarsApi);
app.route('/api/personas', personasApi);
app.route('/api/spaces', spacesApi);
app.route('/api/launch', launchApi);
app.route('/api/services', servicesApi);
app.route('/api/workspace', workspaceApi);
// Read-only view of the Grok Bot bridge, for its owner (see routes-grok-panel.ts).
app.route('/api/grok-panel', grokPanelApi);
app.route('/api/grok-central', grokCentralApi);
app.route('/api/hermes-pi', hermesPiApi);
app.route('/api/gate', gateApi);
app.route('/a2ui', a2uiApi);
app.route('/api/code', codeApi);
app.route('/api/audit', auditApi);
app.route('/api/pillars', pillarsApi);
app.route('/api/credentials', credentialsApi);
app.route('/api', api);
app.route('/api', configApi);

// Serve the built web app in production.
const webDist = path.resolve(new URL('.', import.meta.url).pathname, '../../web/dist');
if (fs.existsSync(webDist)) {
  app.use('/*', serveStatic({ root: path.relative(process.cwd(), webDist) }));
  app.get('*', (c) => c.html(fs.readFileSync(path.join(webDist, 'index.html'), 'utf8')));
}

{
  const notice = movedDataNotice(env.localBox);
  if (notice) console.warn(`[profile] ${notice}`);
}

const server = serve({ fetch: app.fetch, port: env.port, hostname: process.env.HOST || undefined }, (info) => console.log(`[grokbot] server on http://localhost:${info.port}`));
attachCodeSockets(server as unknown as Server);
attachVncRelay(server as unknown as Server);
attachA2uiRelay(server as unknown as Server);
attachLivekitRelay(server as unknown as Server);
// GROKBOT_NO_SCHEDULER=1 for extra dev/test servers sharing a database copy, so routines and triggers don't fire twice.
if (process.env.GROKBOT_NO_SCHEDULER !== '1') {
  initRoutines(enqueue);
  void initTriggers(enqueue);
  startObsidianSync(); // only when OBSIDIAN_VAULT and OBSIDIAN_SYNC_MINUTES are set
  startMemoryRetry(); // retries team-memory saves Hindsight could not take
  startLeadsMirrorRetryLive(); // retries leads the Sheet could not take (Notion is already the record)
  startBackupSchedules(); // each person's GitHub backup schedule
initProactive(enqueue);
} else console.log('[grokbot] scheduler disabled (GROKBOT_NO_SCHEDULER=1)');
// Build-flow, Home Service, Code Mode and Redis as children of Bot HQ, when SERVICES says so (off by default).
startServices();
startIdleWatcher();
startAuditPrune();
startScreenSleeper();
initEngines();
recoverGrokJobs();
startGrokSweep();
startGrokCallbacks();
startGrokBridge();
// Research runs and RSI experiments make paid calls: only the server that runs schedules drives them.
if (process.env.GROKBOT_NO_SCHEDULER !== '1') { startResearchRunner(); startRsiRunner(); startLostassetsResearch(); startPiDurable(enqueue); startGateHook(enqueue); }
if (process.env.GROKBOT_NO_SCHEDULER !== '1') startActivityFile();
