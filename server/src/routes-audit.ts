import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import { listAudit, tracingOn } from './lib/telemetry.js';

/**
 * The signed-in user's audit log (see lib/telemetry.ts): turns, tool calls, approvals, harness permissions,
 * bot-to-bot messages, subagents and Grok Bot jobs, newest first. Page with ?before=<id of the last row>.
 */
export const auditApi = new Hono<AuthVars>();
auditApi.use('*', requireUser);

auditApi.get('/', (c) => {
  const q = c.req.query();
  const rows = listAudit(c.get('user').id, {
    botId: q.botId || undefined,
    action: q.action || undefined,
    before: q.before ? Number(q.before) : undefined,
    limit: q.limit ? Number(q.limit) : undefined,
  });
  return c.json({ rows, tracing: tracingOn, traceUrl: process.env.TELEMETRY_TRACE_URL || null });
});
