import fs from 'node:fs';
import { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Context, type Span } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { db, now } from '../db.js';
import { auditPolicy, pruneByRetention } from '../privacy.js';
import { markStopping } from './stopping.js';

/**
 * Traces and the audit log for every agent run in Bot HQ (see docs/TELEMETRY.md).
 *
 * Traces are OpenTelemetry spans with the GenAI semantic conventions (gen_ai.*) plus Langfuse's own attributes,
 * sent over OTLP. Where they go is configuration only:
 *   LANGFUSE_HOST + LANGFUSE_PUBLIC_KEY + LANGFUSE_SECRET_KEY   → Langfuse's OTLP endpoint
 *   OTEL_EXPORTER_OTLP_ENDPOINT (+ OTEL_EXPORTER_OTLP_HEADERS)    → any OTLP backend (collector, Phoenix, Tempo...)
 *   neither                                                     → spans are not recorded
 *
 * The audit log is a table in grokbot.db and is always on: it must not depend on an outside service being up.
 * Each audit row carries the trace id, so a row links to its trace when one was recorded.
 */

// ---------- config ----------

function fromEnvOrFile(name: string): string {
  const v = process.env[name]?.trim();
  if (v) return v;
  const f = process.env[`${name}_FILE`];
  try { return f ? fs.readFileSync(f, 'utf8').trim() : ''; } catch { return ''; }
}

/** Prompts, replies and tool arguments go into spans unless TELEMETRY_CONTENT=0. Secrets are masked either way. */
const CONTENT = process.env.TELEMETRY_CONTENT !== '0';
const MAX_TEXT = Math.max(200, Number(process.env.TELEMETRY_MAX_TEXT) || 8000);
const AUDIT_DAYS = Number(process.env.AUDIT_RETENTION_DAYS ?? 365);

function exporter(): OTLPTraceExporter | null {
  const host = fromEnvOrFile('LANGFUSE_HOST') || fromEnvOrFile('LANGFUSE_BASE_URL');
  const pk = fromEnvOrFile('LANGFUSE_PUBLIC_KEY');
  const sk = fromEnvOrFile('LANGFUSE_SECRET_KEY');
  if (host && pk && sk) {
    return new OTLPTraceExporter({
      url: `${host.replace(/\/+$/, '')}/api/public/otel/v1/traces`,
      headers: { authorization: `Basic ${Buffer.from(`${pk}:${sk}`).toString('base64')}` },
    });
  }
  // The exporter reads OTEL_EXPORTER_OTLP_* itself.
  if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) return new OTLPTraceExporter();
  return null;
}

const exp = process.env.TELEMETRY_DISABLED === '1' ? null : exporter();
const provider = exp
  ? new TracerProvider({
      resource: resourceFromAttributes({
        'service.name': process.env.OTEL_SERVICE_NAME || 'bot-hq',
        'service.namespace': 'agents',
        'deployment.environment.name': process.env.NODE_ENV || 'production',
      }),
      spanProcessors: [new BatchSpanProcessor({ exporter: exp })],
    })
  : null;
if (provider) {
  trace.setGlobalTracerProvider(provider);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  console.log('[telemetry] tracing on');
  const flush = () => { markStopping(); void provider.shutdown().catch(() => {}); };
  process.once('SIGTERM', flush);
  process.once('SIGINT', flush);
}

export const tracingOn = !!provider;
/** Sends any spans still queued (tests, shutdown). */
export const flushTraces = async () => { await provider?.forceFlush(); };
const tracer = trace.getTracer('bot-hq', '1');

// ---------- content handling ----------

const SECRET_KEY = /(pass(word)?|secret|token|api[_-]?key|authorization|cookie|credential|private[_-]?key)/i;
const SECRET_VALUE = /\b(sk-[A-Za-z0-9_-]{16,}|xai-[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g;

/** A copy with secret-looking keys and values masked. */
export function redact(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') return v.replace(SECRET_VALUE, '[redacted]');
  if (!v || typeof v !== 'object' || depth > 6) return v;
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => redact(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[k] = SECRET_KEY.test(k) ? '[redacted]' : redact(x, depth + 1);
  return out;
}

const clip = (s: string, n = MAX_TEXT) => (s.length > n ? `${s.slice(0, n)}… [${s.length - n} more chars]` : s);
const asText = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v ?? null));

/** Text for a span attribute, or undefined when content capture is off. */
export const content = (v: unknown): string | undefined => (CONTENT && v !== undefined ? clip(asText(redact(v))) : undefined);

// ---------- spans ----------

export type Attrs = Record<string, string | number | boolean | undefined | null>;

function clean(a: Attrs): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(a)) if (v !== undefined && v !== null && v !== '') out[k] = v;
  return out;
}

/** The context a span belongs to; ROOT when there is no parent. */
export const ctxOf = (parent?: Span | null): Context => (parent ? trace.setSpan(ROOT_CONTEXT, parent) : ROOT_CONTEXT);

export function startSpan(name: string, attrs: Attrs, parent?: Context, kind = SpanKind.INTERNAL): Span {
  return tracer.startSpan(name, { kind, attributes: clean(attrs) }, parent ?? ROOT_CONTEXT);
}

export function setAttrs(span: Span | null | undefined, attrs: Attrs) {
  if (span) span.setAttributes(clean(attrs));
}

export function endSpan(span: Span | null | undefined, err?: unknown, attrs: Attrs = {}) {
  if (!span) return;
  setAttrs(span, attrs);
  if (err) {
    const msg = String((err as any)?.message ?? err);
    span.setStatus({ code: SpanStatusCode.ERROR, message: msg.slice(0, 500) });
    span.setAttribute('langfuse.observation.level', 'ERROR');
    span.setAttribute('langfuse.observation.status_message', msg.slice(0, 500));
  }
  span.end();
}

/** W3C traceparent of a span, to carry a trace across a queue (bot → bot, subagents). */
export function traceparentOf(span: Span | null | undefined): string | undefined {
  if (!span || !tracingOn) return undefined;
  const carrier: Record<string, string> = {};
  propagation.inject(trace.setSpan(context.active(), span), carrier);
  return carrier.traceparent;
}

/** The context a traceparent names (ROOT when absent or malformed). */
export function contextFrom(traceparent: string | undefined | null): Context {
  if (!traceparent || !tracingOn) return ROOT_CONTEXT;
  return propagation.extract(ROOT_CONTEXT, { traceparent });
}

const ids = (span: Span | null | undefined) => {
  const sc = span?.spanContext();
  return sc && trace.isSpanContextValid(sc) && tracingOn ? { traceId: sc.traceId, spanId: sc.spanId } : { traceId: null, spanId: null };
};

// ---------- audit log ----------

db.exec(`CREATE TABLE IF NOT EXISTS audit_log (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 at INTEGER NOT NULL,
 user_id TEXT,
 bot_id TEXT,
 actor TEXT NOT NULL,
 action TEXT NOT NULL,
 target TEXT,
 outcome TEXT,
 detail TEXT,
 trace_id TEXT,
 span_id TEXT
);
CREATE INDEX IF NOT EXISTS audit_log_user_at ON audit_log(user_id, at);
CREATE INDEX IF NOT EXISTS audit_log_bot_at ON audit_log(bot_id, at);
CREATE INDEX IF NOT EXISTS audit_log_action_at ON audit_log(action, at);`);

/**
 * Who did what. `actor` is 'user', 'bot:<id>', 'harness:<id>', 'grok' or 'system'.
 * Actions in use: turn.start, turn.end, tool.call, tool.blocked, approval.request, approval.decision,
 * harness.permission, bot.message, subagent.create, subagent.delete, grok.job.
 */
export interface AuditEntry {
  userId?: string | null;
  botId?: string | null;
  actor: string;
  action: string;
  target?: string | null;
  outcome?: string | null;
  detail?: unknown;
  span?: Span | null;
}

const insertAudit = db.prepare('INSERT INTO audit_log(at,user_id,bot_id,actor,action,target,outcome,detail,trace_id,span_id) VALUES (?,?,?,?,?,?,?,?,?,?)');

/**
 * Never throws: an audit write that fails is logged, and the work it describes goes on.
 * The workspace's trace mode decides whether the row is written at all and whether `detail` survives (privacy.ts).
 */
export function audit(e: AuditEntry) {
  try {
    const mode = auditPolicy(e.userId);
    if (mode === 'off') return;
    const { traceId, spanId } = ids(e.span);
    const detail = e.detail === undefined || mode === 'redacted' ? null : clip(JSON.stringify(redact(e.detail)), 16_000);
    insertAudit.run(now(), e.userId ?? null, e.botId ?? null, e.actor, e.action, e.target ?? null, e.outcome ?? null, detail, traceId, spanId);
  } catch (err: any) {
    console.warn('[audit] write failed:', err?.message ?? err);
  }
}

export interface AuditRow { id: number; at: number; botId: string | null; actor: string; action: string; target: string | null; outcome: string | null; detail: unknown; traceId: string | null }

/** A user's audit rows, newest first. Only rows for that user's bots (or about the user) are returned. */
export function listAudit(userId: string, opts: { botId?: string; action?: string; before?: number; limit?: number } = {}): AuditRow[] {
  const where = ['user_id=?'];
  const args: unknown[] = [userId];
  if (opts.botId) { where.push('bot_id=?'); args.push(opts.botId); }
  if (opts.action) { where.push('action LIKE ?'); args.push(`${opts.action.replace(/[%_]/g, '')}%`); }
  if (opts.before) { where.push('id<?'); args.push(opts.before); }
  const limit = Math.min(500, Math.max(1, opts.limit ?? 100));
  return (db.prepare(`SELECT * FROM audit_log WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${limit}`).all(...args) as any[]).map((r) => ({
    id: r.id, at: r.at, botId: r.bot_id, actor: r.actor, action: r.action, target: r.target, outcome: r.outcome,
    detail: r.detail ? safeParse(r.detail) : null, traceId: r.trace_id,
  }));
}

const safeParse = (s: string) => { try { return JSON.parse(s); } catch { return s; } };

/**
 * Daily prune: the workspace-wide AUDIT_RETENTION_DAYS (0 keeps everything) plus each workspace's own setting.
 * With both, the shorter retention wins for a workspace that set one.
 */
export function startAuditPrune() {
  const prune = () => {
    if (AUDIT_DAYS > 0) {
      try { db.prepare('DELETE FROM audit_log WHERE at<?').run(now() - AUDIT_DAYS * 86_400_000); } catch { /* next time */ }
    }
  };
  prune();
  pruneByRetention();
  setInterval(() => { prune(); pruneByRetention(); }, 86_400_000).unref();
}
