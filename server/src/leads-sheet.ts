import { db, now } from './db.js';
import type { Category, LeadIn } from './leads-crm.js';

/**
 * The Google Sheet side of the leads CRM: one-way Notion → Sheet freshness.
 *
 * The tabs the team works from are hand-made, so this file treats them as a contract rather than a
 * dump target: column A holds the CRM Key, the CRM owns a fixed set of research columns, and every
 * other column (Status, notes, the date added, formulas) belongs to the people working the leads and
 * is never written. Rows are matched by that Key, so a lead that already has a row is corrected in
 * place instead of appended again, and a row whose Key the CRM does not know (a legacy prospect) is
 * never touched, promoted, recategorised or removed.
 *
 * Every write goes through a lease on the lead's outbox row, so a retry and a live upsert for the
 * same lead cannot interleave; a failed write is queued and retried, and a retry re-reads the tab
 * first, so an append whose answer was lost is detected instead of duplicated.
 */

export type Run = (userId: string, slug: string, args: Record<string, unknown>) => Promise<any>;

export const TABS: Record<Category, string> = { Handyman: 'Handyman', Outdoor: 'Outdoor Jobs' };

/** CRM-owned columns, 1-based. Everything else is left to the people working the sheet. */
/**
 * Columns the CRM writes on an existing row, 1-based: Lead ID, Name, Area, Service, Priority, Phone,
 * Source, Source URL, Evidence, Budget. Record type, Next action, CRM status, Prior tracker date,
 * Original tracker row and Date Added belong to the people working the sheet and are never rewritten.
 */
export const CRM_COLUMNS = [1, 2, 3, 4, 6, 7, 8, 9, 10, 12] as const;
/** Written once, when the row is created; never touched by an update. */
const INSERT_ONLY = { recordType: 5, nextAction: 11, status: 13, dateAdded: 16 } as const;
const WIDTH = 16;
const CHUNK = 2000;
const MAX_CHUNKS = 10;
const LEASE_MS = 120_000;
const MAX_ATTEMPTS = 8;
const BACKOFF_MS = 60_000;

/** `rows` = what the sheet shows (Keys match on these); `formulas` = the same cells as formulas, only to spot one. */
export interface TabView { tab: string; header: string[]; headerWidth: number; rows: string[][]; formulas: string[][]; byKey: Map<string, number[]> }

export type TabCache = Map<string, TabView>;

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : v === null || v === undefined ? '' : String(v));

/** The row the CRM writes, in the order of the real tabs: Lead ID … Date Added. */
export function sheetRow(lead: LeadIn, key: string): string[] {
  const today = new Date().toISOString().slice(0, 10);
  const row: string[] = [
    key, lead.name, lead.area ?? '', lead.service, 'Lead', tier(lead.score), lead.phone ?? '', lead.source ?? '',
    lead.url ?? '', lead.reason ?? '', lead.reply_draft ? 'Reply draft ready' : 'Review', lead.budget ?? '',
    'New', '', '', today,
  ];
  // Record type, Next action, CRM status and Date Added are initial values only; the two legacy
  // tracker columns (Prior tracker date, Original tracker row) are left for the people who know them.
  row[INSERT_ONLY.recordType - 1] = 'Lead';
  row[INSERT_ONLY.nextAction - 1] = lead.reply_draft ? 'Reply draft ready' : 'Review';
  row[INSERT_ONLY.status - 1] = 'New';
  row[INSERT_ONLY.dateAdded - 1] = today;
  return row;
}

const tier = (score: number) => (score >= 70 ? 'Hot' : score >= 40 ? 'Warm' : 'Cold');

/**
 * The tabs the team already works from, by the header they actually carry. A tab is usable only
 * when the lead key, the priority and the CRM status columns are where this module expects them and
 * the tab is at least 16 columns wide. Anything else is refused, never written blind.
 */
const HEADER_ALIASES = {
  key: /lead id|^key$/,
  priority: /priority|tier/,
  status: /crm status|status/,
};

function headerProblem(view: TabView): string | null {
  if (!view.headerWidth) return `the ${view.tab} tab is empty (no header row)`;
  if (view.headerWidth < WIDTH) return `the ${view.tab} tab has ${view.headerWidth} columns; the contract needs ${WIDTH}`;
  const head = view.header.map((h) => h.toLowerCase());
  if (!HEADER_ALIASES.key.test(head[0] ?? '')) return `the ${view.tab} tab column A is "${view.header[0]}"; expected Lead ID`;
  if (!HEADER_ALIASES.priority.test(head[5] ?? '')) return `the ${view.tab} tab column F is "${view.header[5]}"; expected Priority`;
  if (!HEADER_ALIASES.status.test(head[12] ?? '')) return `the ${view.tab} tab column M is "${view.header[12]}"; expected CRM status`;
  return null;
}

/** Reads a tab once per batch, in chunks so a tab past 2,000 rows still matches its keys. */
export async function readTab(run: Run, userId: string, sheetId: string, tab: string, cache?: TabCache): Promise<TabView> {
  const hit = cache?.get(tab);
  if (hit) return hit;
  const raw: unknown[][] = [];
  const rawFormulas: unknown[][] = [];
  let headerWidth = 0;
  for (let chunk = 0; chunk < MAX_CHUNKS; chunk++) {
    const from = chunk * CHUNK + 1;
    const range = `'${tab}'!A${from}:P${from + CHUNK - 1}`;
    // Two reads of the same range: the shown values (a Key made by a formula still matches), and the
    // formulas ("=...") so writeRow can tell a formula cell and leave it alone.
    const r = await run(userId, 'GOOGLESHEETS_VALUES_GET', { spreadsheet_id: sheetId, range, majorDimension: 'ROWS' });
    const f = await run(userId, 'GOOGLESHEETS_VALUES_GET', { spreadsheet_id: sheetId, range, majorDimension: 'ROWS', value_render_option: 'FORMULA' });
    const values: unknown[][] = Array.isArray(r?.values) ? r.values : [];
    if (chunk === 0 && values[0]) headerWidth = Array.isArray(values[0]) ? values[0].length : 0;
    raw.push(...values);
    rawFormulas.push(...(Array.isArray(f?.values) ? f.values : []));
    if (values.length < CHUNK) break;
  }
  const pad = (row: unknown) => {
    const cells = Array.isArray(row) ? row.map(text) : [];
    return [...cells, ...Array(Math.max(0, WIDTH - cells.length)).fill('')].slice(0, WIDTH);
  };
  const rows = raw.map(pad);
  const formulas = rawFormulas.map(pad);
  const byKey = new Map<string, number[]>();
  rows.forEach((row, i) => {
    if (i === 0) return; // header
    const key = row[0];
    if (!key) return;
    byKey.set(key, [...(byKey.get(key) ?? []), i + 1]); // 1-based sheet row
  });
  const view: TabView = { tab, header: rows[0] ?? [], headerWidth, rows, formulas, byKey };
  cache?.set(tab, view);
  return view;
}

const colName = (n: number) => String.fromCharCode(64 + n); // A..P only

/** Writes the changed CRM cells of one existing row, skipping formulas and the protected columns. */
async function writeRow(run: Run, userId: string, sheetId: string, view: TabView, rowNumber: number, target: string[]): Promise<string[]> {
  const current = view.rows[rowNumber - 1] ?? [];
  const changed: number[] = [];
  for (const col of CRM_COLUMNS) {
    const before = text(current[col - 1]);
    // A formula the team added: leave it, do not overwrite. (A failed formula read leaves `formulas`
    // short; the shown value is checked too, so an unread formula that shows as "=..." is still kept.)
    if (text(view.formulas[rowNumber - 1]?.[col - 1]).startsWith('=') || before.startsWith('=')) continue;
    if (before !== text(target[col - 1])) changed.push(col);
  }
  if (!changed.length) return [];
  const runs: number[][] = [];
  for (const col of changed) {
    const last = runs[runs.length - 1];
    if (last && col === last[last.length - 1] + 1) last.push(col);
    else runs.push([col]);
  }
  const wrote: string[] = [];
  for (const cols of runs) {
    const a = cols[0];
    const b = cols[cols.length - 1];
    await run(userId, 'GOOGLESHEETS_VALUES_UPDATE', {
      spreadsheet_id: sheetId,
      range: `'${view.tab}'!${colName(a)}${rowNumber}:${colName(b)}${rowNumber}`,
      value_input_option: 'RAW',
      major_dimension: 'ROWS',
      values: [cols.map((c) => text(target[c - 1]))],
    });
    wrote.push(`${colName(a)}:${colName(b)}`);
  }
  return wrote;
}

/**
 * A new row carries columns A..M only: the CRM columns plus the initial Record type, Next action and CRM status.
 * Prior tracker date, Original tracker row and Date Added (N..P) are not sent at all, so a default or a formula
 * the team keeps there fills them as it would for a row typed by hand.
 */
const APPEND_WIDTH = 13;

async function appendRow(run: Run, userId: string, sheetId: string, tab: string, row: string[]): Promise<void> {
  await run(userId, 'GOOGLESHEETS_SPREADSHEETS_VALUES_APPEND', {
    spreadsheetId: sheetId,
    range: `'${tab}'!A1`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    values: [row.slice(0, APPEND_WIDTH)],
  });
}

/** Marks the row in the tab a lead just left, so the same Key never lives in two tabs. */
async function markMoved(run: Run, userId: string, sheetId: string, view: TabView, rowNumber: number, toTab: string, key: string) {
  await run(userId, 'GOOGLESHEETS_VALUES_UPDATE', {
    spreadsheet_id: sheetId,
    range: `'${view.tab}'!A${rowNumber}:A${rowNumber}`,
    value_input_option: 'RAW',
    major_dimension: 'ROWS',
    values: [[`${key} [moved to ${toTab}]`]],
  });
}

export interface MirrorOutcome { outcome: 'mirrored' | 'unchanged' | 'pending' | 'failed'; detail: string; error?: string }

/**
 * Brings one lead's row in line with Notion. Idempotent: it re-reads the tabs first, so running it
 * twice writes nothing the second time, a retry after a lost answer finds the row instead of
 * appending a duplicate, and a half-finished category move is completed rather than left behind.
 */
export async function mirrorLead(run: Run, userId: string, sheetId: string, lead: LeadIn, key: string, cache?: TabCache): Promise<MirrorOutcome> {
  const tab = TABS[lead.category];
  const otherTab = TABS[lead.category === 'Handyman' ? 'Outdoor' : 'Handyman'];
  try {
    const view = await readTab(run, userId, sheetId, tab, cache);
    const bad = headerProblem(view);
    if (bad) return { outcome: 'failed', detail: 'header', error: bad };

    const here = view.byKey.get(key) ?? [];
    if (here.length > 1) return { outcome: 'failed', detail: 'ambiguous', error: `${here.length} rows in ${tab} share the key (rows ${here.join(', ')})` };

    const oldView = await readTab(run, userId, sheetId, otherTab, cache);
    const oldBad = headerProblem(oldView);
    if (oldBad) return { outcome: 'failed', detail: 'header', error: oldBad };
    const was = oldView.byKey.get(key) ?? [];
    if (was.length > 1) return { outcome: 'failed', detail: 'ambiguous', error: `${was.length} rows in ${oldView.tab} share the key (rows ${was.join(', ')})` };

    let wrote: string[] = [];
    let detail = '';
    if (here.length === 1) {
      wrote = await writeRow(run, userId, sheetId, view, here[0], sheetRow(lead, key));
      detail = wrote.length ? `updated ${wrote.join(' ')}` : 'row already current';
    } else {
      await appendRow(run, userId, sheetId, tab, sheetRow(lead, key));
      detail = 'added';
    }

    // A move that stopped halfway (the new tab has the row, the old one still has the key) is finished
    // here: the old row keeps every manual column, only its Key stops matching.
    if (was.length === 1) {
      await markMoved(run, userId, sheetId, oldView, was[0], tab, key);
      const next = await readTab(run, userId, sheetId, oldView.tab);
      next.byKey.delete(key);
      cache?.set(oldView.tab, next);
      detail = here.length === 1 ? `finished moving from ${oldView.tab}` : `moved from ${oldView.tab}`;
    }
    return { outcome: wrote.length || here.length === 0 || was.length === 1 ? 'mirrored' : 'unchanged', detail };
  } catch (e: any) {
    return { outcome: 'pending', detail: 'error', error: String(e?.message ?? e).slice(0, 200) };
  }
}

// ---------- the mirror outbox ----------

db.exec(`
CREATE TABLE IF NOT EXISTS leads_mirror (
  user_id TEXT NOT NULL,
  lead_key TEXT NOT NULL,
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_at INTEGER NOT NULL,
  lease_until INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, lead_key)
);
`);

/**
 * Takes the per-lead write lease and stores the payload to write. Returns the lease token, or null
 * when a retry already holds the lease — the caller then leaves the work to that retry.
 */
export function claimMirror(userId: string, key: string, lead: LeadIn): number | null {
  const t = now();
  const row = db.prepare('SELECT lease_until FROM leads_mirror WHERE user_id=? AND lead_key=?').get(userId, key) as any;
  if (row && Number(row.lease_until) > t) return null;
  db.prepare(`INSERT INTO leads_mirror(user_id,lead_key,payload,attempts,last_error,next_at,lease_until,created_at,updated_at)
    VALUES (?,?,?,0,NULL,?,?,?,?)
    ON CONFLICT(user_id,lead_key) DO UPDATE SET payload=excluded.payload, attempts=0, last_error=NULL,
      next_at=excluded.next_at, lease_until=excluded.lease_until, updated_at=excluded.updated_at`)
    .run(userId, key, JSON.stringify(lead), t, t + LEASE_MS, t, t);
  return t;
}

/** The write landed: drop the queued row, but only if nobody refreshed it underneath us. */
export function finishMirror(userId: string, key: string, token: number) {
  db.prepare('DELETE FROM leads_mirror WHERE user_id=? AND lead_key=? AND updated_at=?').run(userId, key, token);
}

/** The write did not land: release the lease and schedule the next attempt. */
export function failMirror(userId: string, key: string, token: number, error: string) {
  const t = now();
  const row = db.prepare('SELECT attempts FROM leads_mirror WHERE user_id=? AND lead_key=? AND updated_at=?').get(userId, key, token) as any;
  if (!row) return; // refreshed or finished by someone else: leave their state alone
  const attempts = Number(row.attempts) + 1;
  if (attempts >= MAX_ATTEMPTS) {
    db.prepare('DELETE FROM leads_mirror WHERE user_id=? AND lead_key=? AND updated_at=?').run(userId, key, token);
    return;
  }
  db.prepare('UPDATE leads_mirror SET attempts=?, last_error=?, next_at=?, lease_until=0 WHERE user_id=? AND lead_key=? AND updated_at=?')
    .run(attempts, error.slice(0, 300), t + Math.min(3_600_000, BACKOFF_MS * 2 ** attempts), userId, key, token);
}

/**
 * Refreshes the payload of a queued lead without touching another attempt's lease. New data starts a new
 * retry budget, so it is never dropped early because of failures that belonged to the older payload.
 */
export function queueMirror(userId: string, key: string, lead: LeadIn, error?: string) {
  const t = now();
  db.prepare(`INSERT INTO leads_mirror(user_id,lead_key,payload,attempts,last_error,next_at,lease_until,created_at,updated_at)
    VALUES (?,?,?,1,?,?,0,?,?)
    ON CONFLICT(user_id,lead_key) DO UPDATE SET payload=excluded.payload, attempts=excluded.attempts, last_error=excluded.last_error,
      next_at=CASE WHEN leads_mirror.next_at > excluded.next_at THEN excluded.next_at ELSE leads_mirror.next_at END,
      updated_at=excluded.updated_at`)
    .run(userId, key, JSON.stringify(lead), error ? error.slice(0, 300) : null, t, t, t);
}

export function clearMirror(userId: string, key: string) {
  db.prepare('DELETE FROM leads_mirror WHERE user_id=? AND lead_key=?').run(userId, key);
}

export function pendingMirrors(userId: string): number {
  return (db.prepare('SELECT COUNT(*) n FROM leads_mirror WHERE user_id=?').get(userId) as any).n;
}

/** Tries every due lead once, under the same lease the live path uses. `force` ignores the backoff. */
export async function retryMirrors(run: Run, opts: { userId?: string; limit?: number; force?: boolean } = {}): Promise<{ delivered: number; waiting: number; failed: number }> {
  const t = now();
  const due = opts.force ? 'lease_until<?' : 'next_at<=? AND lease_until<?';
  const rows = db.prepare(`SELECT user_id, lead_key, payload, attempts FROM leads_mirror
    WHERE ${due} ${opts.userId ? 'AND user_id=?' : ''} ORDER BY next_at LIMIT ?`)
    .all(...([...(opts.force ? [t] : [t, t]), ...(opts.userId ? [opts.userId] : []), Math.min(opts.limit ?? 20, 50)] as any[])) as any[];
  let delivered = 0;
  let failed = 0;
  for (const row of rows) {
    const token = t + 1; // distinct from any live claim taken this millisecond
    const got = db.prepare('UPDATE leads_mirror SET lease_until=?, updated_at=? WHERE user_id=? AND lead_key=? AND lease_until<?')
      .run(t + LEASE_MS, token, row.user_id, row.lead_key, t);
    if (!got.changes) continue;
    const cfg = db.prepare('SELECT sheet_id FROM leads_crm WHERE user_id=?').get(row.user_id) as any;
    if (!cfg?.sheet_id) {
      // Same bounded budget as a write failure: a missing Sheet is a configuration fault, not a loop.
      failMirror(row.user_id, row.lead_key, token, 'no Sheet is configured for this account');
      if (Number(row.attempts) + 1 >= MAX_ATTEMPTS) failed++;
      continue;
    }
    const lead = JSON.parse(row.payload) as LeadIn;
    const out = await mirrorLead(run, row.user_id, cfg.sheet_id, lead, row.lead_key);
    if (out.outcome === 'mirrored' || out.outcome === 'unchanged') {
      finishMirror(row.user_id, row.lead_key, token);
      delivered++;
      continue;
    }
    failMirror(row.user_id, row.lead_key, token, out.error ?? out.detail);
    if (Number(row.attempts) + 1 >= MAX_ATTEMPTS) failed++;
  }
  const waiting = (db.prepare(`SELECT COUNT(*) n FROM leads_mirror ${opts.userId ? 'WHERE user_id=?' : ''}`).get(...(opts.userId ? [opts.userId] : [])) as any).n;
  return { delivered, waiting, failed };
}

/** Run on a timer by the server, like the memory retry. */
export function startLeadsMirrorRetry(run: Run) {
  const t = setInterval(() => { retryMirrors(run).catch(() => {}); }, 5 * 60_000);
  t.unref();
}
