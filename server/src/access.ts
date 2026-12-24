import { addColumn, db, now } from './db.js';
import { workspaceOf } from './team-members.js';

/**
 * Who may do what in a workspace, and what the workspace may spend.
 *
 * Members already share the owner's data (team-members.ts); this adds a role to each membership so a person can be
 * read-only or allowed to work, and adds token accounting so a runaway bot cannot burn a month of credits in an
 * afternoon. Everything here is additive: a workspace with no rows behaves exactly as it did before (owner full
 * control, no spending limit).
 */

export class AccessError extends Error {}

/** A person's standing in a workspace. The owner is never a member row; everyone else is. */
export type Role = 'owner' | 'editor' | 'viewer';
const ROLE_ORDER: Record<Role, number> = { owner: 3, editor: 2, viewer: 1 };

addColumn('workspace_members', 'role', "TEXT NOT NULL DEFAULT 'editor'");
addColumn('workspace_members', 'monthly_usd', 'REAL');

db.exec(`
CREATE TABLE IF NOT EXISTS usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  bot_id TEXT,
  kind TEXT NOT NULL DEFAULT 'turn',
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  usd REAL NOT NULL DEFAULT 0,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_events_user_at ON usage_events(user_id, at);
CREATE TABLE IF NOT EXISTS spend_limits (
  user_id TEXT PRIMARY KEY,
  monthly_usd REAL NOT NULL DEFAULT 0,
  alert_at REAL NOT NULL DEFAULT 0.8,
  updated_at INTEGER NOT NULL
);
`);

/** Per-million-token rates used when only token counts are known. Env-overridable, never negative. */
const rate = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
};
export const RATES = {
  get inputPerMTok() { return rate('USD_PER_MTOK_IN', 3); },
  get outputPerMTok() { return rate('USD_PER_MTOK_OUT', 15); },
};

export function roleOf(workspaceId: string, userId: string): Role {
  if (userId === workspaceId) return 'owner';
  const r = db.prepare('SELECT role FROM workspace_members WHERE user_id=? AND workspace_id=?').get(userId, workspaceId) as any;
  const role = r?.role as Role | undefined;
  return role && role in ROLE_ORDER ? role : 'editor';
}

export const atLeast = (have: Role, need: Role) => ROLE_ORDER[have] >= ROLE_ORDER[need];

/** Changing settings, secrets, members, policies, or money needs an editor; reading is open to a viewer. */
export function requireEditor(workspaceId: string, userId: string, what = 'do that') {
  if (!atLeast(roleOf(workspaceId, userId), 'editor')) throw new AccessError(`A read-only member cannot ${what}.`);
}

export function setRole(workspaceId: string, memberId: string, role: string) {
  if (role !== 'editor' && role !== 'viewer') throw new AccessError('A role is either editor or viewer.');
  const r = db.prepare('UPDATE workspace_members SET role=? WHERE user_id=? AND workspace_id=?').run(role, memberId, workspaceId);
  if (!r.changes) throw new AccessError('They are not a member of this workspace.');
}

export function memberRoles(workspaceId: string): Map<string, Role> {
  const rows = db.prepare('SELECT user_id, role FROM workspace_members WHERE workspace_id=?').all(workspaceId) as { user_id: string; role: Role }[];
  return new Map(rows.map((r) => [r.user_id, r.role]));
}

// ---------- spending ----------

export function addUsage(e: { workspaceId: string; userId?: string; botId?: string | null; inputTokens?: number; outputTokens?: number; usd?: number; kind?: string }) {
  try {
    const i = Math.max(0, Math.round(e.inputTokens ?? 0));
    const o = Math.max(0, Math.round(e.outputTokens ?? 0));
    const usd = e.usd ?? (i / 1e6) * RATES.inputPerMTok + (o / 1e6) * RATES.outputPerMTok;
    db.prepare('INSERT INTO usage_events(user_id,bot_id,kind,input_tokens,output_tokens,usd,at) VALUES (?,?,?,?,?,?,?)')
      .run(e.workspaceId, e.botId ?? null, e.kind ?? 'turn', i, o, usd, now());
  } catch (err: any) {
    console.warn('[usage] write failed:', err?.message ?? err);
  }
}

const monthStart = () => {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
};

export interface Usage { usd: number; inputTokens: number; outputTokens: number; events: number; byBot: { botId: string | null; usd: number; events: number }[] }

export function monthUsage(workspaceId: string, since = monthStart()): Usage {
  const r = db.prepare('SELECT COALESCE(SUM(usd),0) usd, COALESCE(SUM(input_tokens),0) i, COALESCE(SUM(output_tokens),0) o, COUNT(*) n FROM usage_events WHERE user_id=? AND at>=?')
    .get(workspaceId, since) as any;
  const byBot = (db.prepare('SELECT bot_id, COALESCE(SUM(usd),0) usd, COUNT(*) n FROM usage_events WHERE user_id=? AND at>=? GROUP BY bot_id ORDER BY usd DESC LIMIT 25')
    .all(workspaceId, since) as any[]).map((x) => ({ botId: x.bot_id, usd: x.usd, events: x.n }));
  return { usd: r.usd, inputTokens: r.i, outputTokens: r.o, events: r.n, byBot };
}

export function memberUsage(workspaceId: string, since = monthStart()): Map<string, number> {
  const rows = db.prepare('SELECT bot_id, COALESCE(SUM(usd),0) usd FROM usage_events WHERE user_id=? AND at>=? GROUP BY bot_id').all(workspaceId, since) as any[];
  return new Map(rows.map((r) => [r.bot_id ?? '', r.usd]));
}

export function getLimit(workspaceId: string): { monthlyUsd: number; alertAt: number } {
  const r = db.prepare('SELECT monthly_usd, alert_at FROM spend_limits WHERE user_id=?').get(workspaceId) as any;
  return { monthlyUsd: r?.monthly_usd ?? 0, alertAt: r?.alert_at ?? 0.8 };
}

export function setLimit(workspaceId: string, monthlyUsd: number, alertAt?: number) {
  const cap = Number.isFinite(monthlyUsd) ? Math.max(0, monthlyUsd) : 0;
  if (cap > 100_000) throw new AccessError('That monthly limit is implausibly large.');
  const alert = alertAt === undefined ? getLimit(workspaceId).alertAt : Math.min(1, Math.max(0.1, alertAt));
  db.prepare('INSERT INTO spend_limits(user_id,monthly_usd,alert_at,updated_at) VALUES (?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET monthly_usd=excluded.monthly_usd, alert_at=excluded.alert_at, updated_at=excluded.updated_at')
    .run(workspaceId, cap, alert, now());
  return { monthlyUsd: cap, alertAt: alert };
}

export interface Budget { limit: number; spent: number; remaining: number; pct: number; over: boolean; alert: boolean }

/** A limit of 0 means no limit, which is how every workspace starts. */
export function budgetState(workspaceId: string): Budget {
  const { monthlyUsd, alertAt } = getLimit(workspaceId);
  const spent = monthUsage(workspaceId).usd;
  const pct = monthlyUsd > 0 ? spent / monthlyUsd : 0;
  return { limit: monthlyUsd, spent, remaining: monthlyUsd > 0 ? Math.max(0, monthlyUsd - spent) : Infinity, pct, over: monthlyUsd > 0 && spent >= monthlyUsd, alert: monthlyUsd > 0 && pct >= alertAt };
}

export const overBudget = (workspaceId: string) => budgetState(workspaceId).over;

/** A person's own cap, if one is set on their membership (0 or none = only the workspace limit applies). */
export function memberCap(workspaceId: string, memberId: string): number {
  const r = db.prepare('SELECT monthly_usd FROM workspace_members WHERE user_id=? AND workspace_id=?').get(memberId, workspaceId) as any;
  return r?.monthly_usd ?? 0;
}

export function setMemberCap(workspaceId: string, memberId: string, monthlyUsd: number | null) {
  const cap = monthlyUsd === null || !Number.isFinite(monthlyUsd) ? null : Math.max(0, monthlyUsd);
  const r = db.prepare('UPDATE workspace_members SET monthly_usd=? WHERE user_id=? AND workspace_id=?').run(cap, memberId, workspaceId);
  if (!r.changes) throw new AccessError('They are not a member of this workspace.');
}

/** The workspace a bot's owner works in, for recording spend against the right budget. */
export const workspaceFor = (userId: string) => workspaceOf(db, userId);

/** Spend per day for the last `days` days, oldest first, with days that had no work filled in as zero. */
export function listUsageHistory(workspaceId: string, days: number): { date: string; usd: number; tokens: number }[] {
  const start = new Date(now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const rows = db.prepare(`SELECT date(at/1000,'unixepoch') d, COALESCE(SUM(usd),0) usd, COALESCE(SUM(input_tokens+output_tokens),0) t
    FROM usage_events WHERE user_id=? AND at>=? GROUP BY d`).all(workspaceId, now() - days * 86_400_000) as { d: string; usd: number; t: number }[];
  const byDay = new Map(rows.map((r) => [r.d, r]));
  const out: { date: string; usd: number; tokens: number }[] = [];
  for (let i = 0; i < days; i++) {
    const date = new Date(Date.parse(`${start}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10);
    const r = byDay.get(date);
    out.push({ date, usd: r?.usd ?? 0, tokens: r?.t ?? 0 });
  }
  return out;
}
