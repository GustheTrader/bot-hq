import { db, now } from './db.js';

/**
 * What a workspace keeps about its bots' work, and for how long.
 *
 * Traces are the audit rows in lib/telemetry.ts (turn start/end, tool calls, approvals) plus whatever OTel exporter
 * is configured. This module decides whether a row is written at all, whether its `detail` survives, how long rows
 * live, and lets a person download or erase what is held about their workspace. It never touches chat messages,
 * tasks or board cards: erasing traces leaves the work itself alone.
 */

export type TraceMode = 'full' | 'redacted' | 'off';
export interface Privacy { traceMode: TraceMode; retentionDays: number; updatedAt: number | null }

export class PrivacyError extends Error {}

db.exec(`CREATE TABLE IF NOT EXISTS privacy_settings (
  user_id TEXT PRIMARY KEY,
  trace_mode TEXT NOT NULL DEFAULT 'full',
  retention_days INTEGER NOT NULL DEFAULT 365,
  updated_at INTEGER NOT NULL
)`);

const DEFAULT: Privacy = { traceMode: 'full', retentionDays: 365, updatedAt: null };
const modes = new Set<TraceMode>(['full', 'redacted', 'off']);

export function getPrivacy(workspaceId: string): Privacy {
  const r = db.prepare('SELECT trace_mode, retention_days, updated_at FROM privacy_settings WHERE user_id=?').get(workspaceId) as any;
  if (!r) return { ...DEFAULT };
  return {
    traceMode: modes.has(r.trace_mode) ? r.trace_mode : 'full',
    retentionDays: Number.isFinite(r.retention_days) ? r.retention_days : 365,
    updatedAt: r.updated_at ?? null,
  };
}

export function setPrivacy(workspaceId: string, patch: { traceMode?: string; retentionDays?: number }): Privacy {
  const cur = getPrivacy(workspaceId);
  const mode = patch.traceMode === undefined ? cur.traceMode : patch.traceMode as TraceMode;
  if (!modes.has(mode)) throw new PrivacyError('Trace mode is full, redacted or off.');
  const days = patch.retentionDays === undefined ? cur.retentionDays : Math.round(patch.retentionDays);
  if (!Number.isFinite(days) || days < 0 || days > 3650) throw new PrivacyError('Retention is 0 (keep forever) to 3650 days.');
  db.prepare('INSERT INTO privacy_settings(user_id,trace_mode,retention_days,updated_at) VALUES (?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET trace_mode=excluded.trace_mode, retention_days=excluded.retention_days, updated_at=excluded.updated_at')
    .run(workspaceId, mode, days, now());
  return getPrivacy(workspaceId);
}

/**
 * How to record a row for this workspace: 'off' means do not write it, 'redacted' means keep the who/what but drop
 * the detail payload (which can hold prompts, file contents and tool arguments). Called by every audit write.
 */
export function auditPolicy(workspaceId: string | null | undefined): TraceMode {
  if (!workspaceId) return 'full';
  try { return getPrivacy(workspaceId).traceMode; } catch { return 'full'; }
}

export interface TraceExport { generatedAt: number; workspaceId: string; privacy: Privacy; rows: unknown[] }

/** Everything held in the audit trace for a workspace, as one JSON document. */
export function exportTrace(workspaceId: string, limit = 50_000): TraceExport {
  const rows = (db.prepare('SELECT * FROM audit_log WHERE user_id=? ORDER BY id DESC LIMIT ?').all(workspaceId, limit) as any[])
    .map((r) => ({
      id: r.id, at: r.at, botId: r.bot_id, actor: r.actor, action: r.action, target: r.target, outcome: r.outcome,
      detail: r.detail ? safeParse(r.detail) : null, traceId: r.trace_id, spanId: r.span_id,
    }));
  return { generatedAt: now(), workspaceId, privacy: getPrivacy(workspaceId), rows };
}

const safeParse = (s: string) => { try { return JSON.parse(s); } catch { return s; } };

/**
 * Erases audit trace rows for a workspace, older than `before` (a timestamp; 0 = every row). Needs an explicit
 * `confirm: 'erase'` so a stray request cannot wipe the record; the route supplies it, and the caller is told how
 * many rows went. Chat messages, tasks, cards and bots are untouched.
 */
export function eraseTrace(workspaceId: string, before: number, confirm: string): { deleted: number } {
  if (confirm !== 'erase') throw new PrivacyError("Pass confirm='erase' to erase trace rows.");
  const cutoff = Number.isFinite(before) && before > 0 ? before : now() + 1;
  const r = db.prepare('DELETE FROM audit_log WHERE user_id=? AND at<?').run(workspaceId, cutoff);
  return { deleted: r.changes };
}

/** Daily prune honouring each workspace's own retention. 0 days keeps everything for that workspace. */
export function pruneByRetention() {
  try {
    const rows = db.prepare('SELECT user_id, retention_days FROM privacy_settings WHERE retention_days>0').all() as any[];
    const prune = db.prepare('DELETE FROM audit_log WHERE user_id=? AND at<?');
    for (const r of rows) prune.run(r.user_id, now() - r.retention_days * 86_400_000);
  } catch { /* next time */ }
}
