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
 * Writes that fail are queued per lead in `leads_mirror` and retried later; a retry re-reads the tab
 * first, so an append whose answer was lost (timeout, 5xx) is detected instead of duplicated.
 */

export type Run = (userId: string, slug: string, args: Record<string, unknown>) => Promise<any>;

export const TABS: Record<Category, string> = { Handyman: 'Handyman', Outdoor: 'Outdoor Jobs' };

/** CRM-owned columns, 1-based, in the order sheetRow writes them. Everything else is left alone. */
export const CRM_COLUMNS = [1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 14] as const;
const WIDTH = 16;
const READ_ROWS = 2000;

export interface TabView { tab: string; header: string[]; rows: string[][]; byKey: Map<string, number[]> }

export type TabCache = Map<string, TabView>;

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : v === null || v === undefined ? '' : String(v));

/** The row the CRM would write for this lead, in tab-column order (16 values, as the tabs have). */
export function sheetRow(lead: LeadIn, key: string): string[] {
  const today = new Date().toISOString().slice(0, 10);
  return [
    key, lead.name, lead.area ?? '', lead.service, 'Lead', tier(lead.score), lead.phone ?? '', lead.source ?? '',
    lead.url ?? '', lead.reason ?? '', lead.reply_draft ? 'Reply draft ready' : 'Review', lead.budget ?? '',
    'New', lead.posted ?? '', '', today,
  ];
}

const tier = (score: number) => (score >= 70 ? 'Hot' : score >= 40 ? 'Warm' : 'Cold');

/** A tab is usable only when its first header cell says Key: a renamed or rebuilt tab is refused, not guessed at. */
function headerProblem(view: TabView): string | null {
  if (!view.rows.length) return `the ${view.tab} tab is empty (no header row)`;
  const head = view.header.map((h) => h.toLowerCase());
  if (head[0] !== 'key') return `the ${view.tab} tab does not start with a Key column`;
  if (view.header.length < 12) return `the ${view.tab} tab has ${view.header.length} columns; at least 12 are expected`;
  if (!head[5]?.includes('tier')) return `the ${view.tab} tab column F is not Tier`;
  return null;
}

/** Reads a tab once per batch, padding ragged rows so fixed-column indexing is safe. */
export async function readTab(run: Run, userId: string, sheetId: string, tab: string, cache?: TabCache): Promise<TabView> {
  const hit = cache?.get(tab);
  if (hit) return hit;
  const range = `'${tab}'!A1:P${READ_ROWS}`;
  const r = await run(userId, 'GOOGLESHEETS_VALUES_GET', { spreadsheet_id: sheetId, range, majorDimension: 'ROWS' });
  const values: unknown[][] = Array.isArray(r?.values) ? r.values : [];
  const rows = values.map((row) => {
    const cells = Array.isArray(row) ? row.map(text) : [];
    return [...cells, ...Array(Math.max(0, WIDTH - cells.length)).fill('')].slice(0, WIDTH);
  });
  const header = rows[0] ?? [];
  const byKey = new Map<string, number[]>();
  rows.forEach((row, i) => {
    if (i === 0) return; // header
    const key = row[0];
    if (!key) return;
    byKey.set(key, [...(byKey.get(key) ?? []), i + 1]); // 1-based sheet row
  });
  const view: TabView = { tab, header, rows, byKey };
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
    if (before.startsWith('=')) continue; // a formula the team added: leave it, do not overwrite
    if (before !== text(target[col - 1])) changed.push(col);
  }
  if (!changed.length) return [];
  // Contiguous runs keep this to one call for the usual case (a handful of neighbouring columns).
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

async function appendRow(run: Run, userId: string, sheetId: string, tab: string, row: string[]): Promise<void> {
  await run(userId, 'GOOGLESHEETS_SPREADSHEETS_VALUES_APPEND', {
    spreadsheetId: sheetId,
    range: `'${tab}'!A1`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    values: [row],
  });
}

export interface MirrorOutcome { outcome: 'mirrored' | 'unchanged' | 'pending' | 'failed'; detail: string; error?: string }

/**
 * Brings one lead's row in line with Notion. Idempotent: it re-reads the tab first, so running it
 * twice writes nothing the second time, and a retry after a lost answer finds the row instead of
 * appending a duplicate.
 */
export async function mirrorLead(run: Run, userId: string, sheetId: string, lead: LeadIn, key: string, cache?: TabCache): Promise<MirrorOutcome> {
  const tab = TABS[lead.category];
  const other = TABS[lead.category === 'Handyman' ? 'Outdoor' : 'Handyman'];
  try {
    const view = await readTab(run, userId, sheetId, tab, cache);
    const bad = headerProblem(view);
    if (bad) return { outcome: 'failed', detail: 'header', error: bad };

    const here = view.byKey.get(key) ?? [];
    if (here.length > 1) return { outcome: 'failed', detail: 'ambiguous', error: `${here.length} rows in ${tab} share the key (rows ${here.join(', ')})` };

    if (here.length === 1) {
      const wrote = await writeRow(run, userId, sheetId, view, here[0], sheetRow(lead, key));
      return wrote.length ? { outcome: 'mirrored', detail: `updated ${wrote.join(' ')}` } : { outcome: 'unchanged', detail: 'row already current' };
    }

    // Not in its own tab: it may have changed category, in which case the old row keeps every manual
    // column and only stops matching the CRM key. Nothing is deleted.
    const oldView = await readTab(run, userId, sheetId, other, cache);
    const oldBad = headerProblem(oldView);
    if (oldBad) return { outcome: 'failed', detail: 'header', error: oldBad };
    const was = oldView.byKey.get(key) ?? [];
    if (was.length > 1) return { outcome: 'failed', detail: 'ambiguous', error: `${was.length} rows in ${oldView.tab} share the key` };

    await appendRow(run, userId, sheetId, tab, sheetRow(lead, key));
    if (was.length === 1) {
      const row = was[0];
      await run(userId, 'GOOGLESHEETS_VALUES_UPDATE', {
        spreadsheet_id: sheetId,
        range: `'${oldView.tab}'!A${row}:A${row}`,
        value_input_option: 'RAW',
        major_dimension: 'ROWS',
        values: [[`${key} [moved to ${tab}]`]],
      });
      const next = await readTab(run, userId, sheetId, oldView.tab);
      next.byKey.delete(key);
      cache?.set(oldView.tab, next);
      return { outcome: 'mirrored', detail: `moved from ${oldView.tab} to ${tab}` };
    }
    return { outcome: 'mirrored', detail: 'added' };
  } catch (e: any) {
    return { outcome: 'pending', detail: 'error', error: String(e?.message ?? e).slice(0, 200) };
  }
}

const oldTabName = (lead: LeadIn) => TABS[lead.category === 'Handyman' ? 'Outdoor' : 'Handyman'];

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

const MAX_ATTEMPTS = 8;

/** Queues (or refreshes) one lead for the Sheet. The payload is the lead as Notion now has it. */
export function queueMirror(userId: string, key: string, lead: LeadIn, error?: string) {
  const t = now();
  // Eligible at once: the attempt that produced this row already failed, so the next tick may try it
  // again; retryMirrors applies the backoff from there.
  db.prepare(`INSERT INTO leads_mirror(user_id,lead_key,payload,attempts,last_error,next_at,lease_until,created_at,updated_at)
    VALUES (?,?,?,?,?,?,0,?,?)
    ON CONFLICT(user_id,lead_key) DO UPDATE SET payload=excluded.payload, last_error=excluded.last_error,
      next_at=excluded.next_at, lease_until=0, updated_at=excluded.updated_at`)
    .run(userId, key, JSON.stringify(lead), error ? 1 : 0, error ? error.slice(0, 300) : null, t, t, t);
}

export function clearMirror(userId: string, key: string) {
  db.prepare('DELETE FROM leads_mirror WHERE user_id=? AND lead_key=?').run(userId, key);
}

export function pendingMirrors(userId: string): number {
  return (db.prepare('SELECT COUNT(*) n FROM leads_mirror WHERE user_id=?').get(userId) as any).n;
}

/** Tries every due lead once. `run` is optional so the timer can use the live Composio runner. */
export async function retryMirrors(run: Run, opts: { userId?: string; limit?: number } = {}): Promise<{ delivered: number; waiting: number; failed: number }> {
  const t = now();
  const rows = db.prepare(`SELECT user_id, lead_key, payload, attempts FROM leads_mirror
    WHERE next_at<=? AND lease_until<? ${opts.userId ? 'AND user_id=?' : ''} ORDER BY next_at LIMIT ?`)
    .all(...([t, t, ...(opts.userId ? [opts.userId] : []), Math.min(opts.limit ?? 20, 50)] as any[])) as any[];
  let delivered = 0;
  let failed = 0;
  for (const row of rows) {
    // Lease so two ticks (or a running upsert) cannot apply the same lead at once.
    const got = db.prepare('UPDATE leads_mirror SET lease_until=?, updated_at=? WHERE user_id=? AND lead_key=? AND lease_until<?')
      .run(t + 120_000, t, row.user_id, row.lead_key, t);
    if (!got.changes) continue;
    const cfg = db.prepare('SELECT sheet_id FROM leads_crm WHERE user_id=?').get(row.user_id) as any;
    if (!cfg?.sheet_id) {
      db.prepare('UPDATE leads_mirror SET attempts=attempts+1, last_error=?, next_at=?, lease_until=0 WHERE user_id=? AND lead_key=?')
        .run('no Sheet is configured for this account', t + 60_000, row.user_id, row.lead_key);
      failed++;
      continue;
    }
    const lead = JSON.parse(row.payload) as LeadIn;
    const out = await mirrorLead(run, row.user_id, cfg.sheet_id, lead, row.lead_key);
    if (out.outcome === 'mirrored' || out.outcome === 'unchanged') {
      clearMirror(row.user_id, row.lead_key);
      delivered++;
      continue;
    }
    const attempts = Number(row.attempts) + 1;
    const giveUp = attempts >= MAX_ATTEMPTS;
    db.prepare('UPDATE leads_mirror SET attempts=?, last_error=?, next_at=?, lease_until=0, updated_at=? WHERE user_id=? AND lead_key=?')
      .run(attempts, (out.error ?? out.detail).slice(0, 300), t + Math.min(3_600_000, 60_000 * 2 ** attempts), t, row.user_id, row.lead_key);
    if (giveUp) { db.prepare('DELETE FROM leads_mirror WHERE user_id=? AND lead_key=?').run(row.user_id, row.lead_key); failed++; }
  }
  const waiting = (db.prepare(`SELECT COUNT(*) n FROM leads_mirror ${opts.userId ? 'WHERE user_id=?' : ''}`).get(...(opts.userId ? [opts.userId] : [])) as any).n;
  return { delivered, waiting, failed };
}

/** Run on a timer by the server, like the memory retry. */
export function startLeadsMirrorRetry(run: Run) {
  const t = setInterval(() => { retryMirrors(run).catch(() => {}); }, 5 * 60_000);
  t.unref();
}
