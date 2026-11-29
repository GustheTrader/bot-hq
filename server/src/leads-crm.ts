import { db, now } from './db.js';
import { executeComposio } from './composio.js';
import { claimMirror, failMirror, finishMirror, mirrorLead, pendingMirrors, queueMirror, retryMirrors, startLeadsMirrorRetry, type Run, type TabCache } from './leads-sheet.js';

export { pendingMirrors, retryMirrors, startLeadsMirrorRetry };

/** Starts the timed mirror retry with the live Composio runner (the server calls this once at boot). */
export function startLeadsMirrorRetryLive() {
  startLeadsMirrorRetry((u, s, a) => run(u, s, a));
}

/**
 * Leads CRM: a Notion database the bots fill with the leads they find (Sam, the Sierra Home Pro
 * lead scout, first), mirrored into the Google Sheet tabs the team already works from.
 *
 * Writes go through the user's own Composio connections (Notion, Google Sheets), so no token is
 * stored here. The rules live in code, not in a prompt: one row per lead (matched on a key built
 * from its link, or name + area when there is none), Tier comes from Score, and a lead's Status is
 * never moved backwards by a re-scrape, because people change it in Notion.
 */

db.exec(`
CREATE TABLE IF NOT EXISTS leads_crm (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  notion_database_id TEXT NOT NULL,
  notion_url TEXT,
  sheet_id TEXT,
  updated_at INTEGER NOT NULL
);
`);

export type Tier = 'Hot' | 'Warm' | 'Cold';
export type Category = 'Handyman' | 'Outdoor';
export const STATUSES = ['New', 'Contacted', 'Quoted', 'Won', 'Lost'] as const;

/** Score 0–100 → tier. One rule for every bot and every run. */
export function tierFor(score: number): Tier {
  return score >= 70 ? 'Hot' : score >= 40 ? 'Warm' : 'Cold';
}

export interface LeadIn {
  name: string;
  category: Category;
  service: string;
  score: number;
  area?: string;
  source?: string;
  url?: string;
  phone?: string;
  email?: string;
  posted?: string;
  reason?: string;
  reply_draft?: string;
  budget?: string;
}

/** The Notion columns, in the order the database is created with. */
const COLUMNS: { name: string; type: string }[] = [
  { name: 'Lead', type: 'title' },
  { name: 'Tier', type: 'select' },
  { name: 'Score', type: 'number' },
  { name: 'Category', type: 'select' },
  { name: 'Service', type: 'rich_text' },
  { name: 'Status', type: 'select' },
  { name: 'Area', type: 'rich_text' },
  { name: 'Source', type: 'select' },
  { name: 'URL', type: 'url' },
  { name: 'Phone', type: 'phone_number' },
  { name: 'Email', type: 'email' },
  { name: 'Posted', type: 'date' },
  { name: 'Found', type: 'date' },
  { name: 'Reason', type: 'rich_text' },
  { name: 'Reply draft', type: 'rich_text' },
  { name: 'Budget', type: 'rich_text' },
  { name: 'Key', type: 'rich_text' },
];

// ---------- the Composio calls (swappable in tests) ----------

type Runner = (userId: string, slug: string, args: Record<string, unknown>) => Promise<any>;
let run: Runner = async (userId, slug, args) => {
  const r = await executeComposio(userId, slug, args);
  const err = (r as any)?.error ?? ((r as any)?.successful === false ? 'the action failed' : null);
  if (err) throw new Error(`${slug}: ${typeof err === 'string' ? err : JSON.stringify(err)}`.slice(0, 300));
  return (r as any)?.data ?? r;
};
export function setRunnerForTests(fn: Runner) { run = fn; }

/** Composio sometimes wraps the API answer once more. */
const unwrap = (d: any) => d?.response_data ?? d?.data ?? d;

// ---------- config ----------

export interface CrmConfig { notionDatabaseId: string; notionUrl: string | null; sheetId: string | null }
export function crmConfig(userId: string): CrmConfig | null {
  const r = db.prepare('SELECT * FROM leads_crm WHERE user_id=?').get(userId) as any;
  return r ? { notionDatabaseId: r.notion_database_id, notionUrl: r.notion_url ?? null, sheetId: r.sheet_id ?? null } : null;
}

/** A Notion page or database id from a URL or a bare id (32 hex, with or without dashes). */
export function notionId(s: string): string | null {
  const m = /([0-9a-f]{32})(?:[?#].*)?$/i.exec(s.replace(/-/g, '')) ?? /([0-9a-f]{32})/i.exec(s.replace(/-/g, ''));
  return m ? m[1].toLowerCase() : null;
}
export function sheetId(s: string): string | null {
  const m = /\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})/.exec(s) ?? /^([A-Za-z0-9_-]{30,})$/.exec(s.trim());
  return m ? m[1] : null;
}

/**
 * Create the leads database under a Notion page (or adopt an existing database) and remember it,
 * with the Google Sheet to mirror into. Calling it again only changes what was given.
 */
export async function setupCrm(userId: string, opts: { parentPage?: string; database?: string; sheet?: string; title?: string }): Promise<CrmConfig> {
  const have = crmConfig(userId);
  let dbId = have?.notionDatabaseId ?? null;
  let url = have?.notionUrl ?? null;
  if (opts.database) {
    dbId = notionId(opts.database);
    if (!dbId) throw new Error('That isn’t a Notion database link or id.');
    url = opts.database.startsWith('http') ? opts.database : url;
  } else if (opts.parentPage) {
    const parent = notionId(opts.parentPage);
    if (!parent) throw new Error('That isn’t a Notion page link or id.');
    const made = unwrap(await run(userId, 'NOTION_CREATE_DATABASE', { parent_id: parent, title: opts.title?.trim() || 'Leads', properties: COLUMNS }));
    dbId = notionId(String(made?.id ?? '')) ;
    url = typeof made?.url === 'string' ? made.url : null;
    if (!dbId) throw new Error('Notion did not return the new database.');
  }
  if (!dbId) throw new Error('Give a Notion page to create the database under, or an existing database.');
  const sheet = opts.sheet ? sheetId(opts.sheet) : have?.sheetId ?? null;
  if (opts.sheet && !sheet) throw new Error('That isn’t a Google Sheets link.');
  db.prepare(`INSERT INTO leads_crm(user_id, notion_database_id, notion_url, sheet_id, updated_at) VALUES (?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET notion_database_id=excluded.notion_database_id, notion_url=excluded.notion_url, sheet_id=excluded.sheet_id, updated_at=excluded.updated_at`)
    .run(userId, dbId, url, sheet, now());
  return crmConfig(userId)!;
}

// ---------- leads ----------

/** The duplicate key: the link without tracking bits, else name + area. */
export function leadKey(l: Pick<LeadIn, 'url' | 'name' | 'area'>): string {
  if (l.url) {
    try {
      const u = new URL(l.url.trim());
      for (const p of [...u.searchParams.keys()]) if (/^(utm_|fbclid|gclid|ref|mibextid|s$|si$)/i.test(p)) u.searchParams.delete(p);
      u.hash = '';
      return `${u.host.replace(/^(www|m)\./, '')}${u.pathname.replace(/\/+$/, '')}${u.search}`.toLowerCase();
    } catch { /* not a URL: fall through */ }
  }
  const part = (s?: string) => (s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  return `${part(l.name)}|${part(l.area)}`;
}

const clip = (s: unknown, n = 1900) => (typeof s === 'string' ? s.trim().slice(0, n) : '');
const isoDate = (s?: string) => {
  if (!s) return '';
  // A date written as YYYY-MM-DD (with or without a time) is kept as written: converting it to UTC
  // would move an evening post in Reno to the next day.
  const lit = /^(\d{4}-\d{2}-\d{2})(?:$|[T ])/.exec(s.trim());
  if (lit) {
    // Date rolls impossible days over (2026-02-30 becomes March 2), so the parts must come back unchanged.
    const d = new Date(`${lit[1]}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === lit[1] ? lit[1] : '';
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
};

export function validateLead(l: any): LeadIn | string {
  if (!l || typeof l !== 'object') return 'not an object';
  const name = clip(l.name, 200);
  if (!name) return 'name is required';
  const category = /^outdoor/i.test(String(l.category ?? '')) ? 'Outdoor' : /^handy/i.test(String(l.category ?? '')) ? 'Handyman' : null;
  if (!category) return 'category must be Handyman or Outdoor';
  const score = Number(l.score);
  if (!Number.isFinite(score) || score < 0 || score > 100) return 'score must be 0–100';
  const service = clip(l.service, 500);
  if (!service) return 'service is required';
  const url = clip(l.url, 600);
  if (url && !/^https?:\/\//i.test(url)) return 'url must start with http(s)://';
  // An absent field stays absent, so an update leaves the value a person or an earlier run put there:
  // sending the empty string would erase research the caller simply did not repeat.
  const out: LeadIn = { name, category, service, score: Math.round(score) };
  const maybe = (field: keyof LeadIn, value: unknown, n: number) => {
    const v = clip(value, n);
    if (v) (out as any)[field] = v;
  };
  maybe('area', l.area, 200);
  // Source is a single-select in Notion, so a comma there would split the option; normalise it here,
  // not only at write time, or every refresh looks like a change and rewrites the page.
  maybe('source', typeof l.source === 'string' ? l.source.replace(/,/g, ' ') : '', 80);
  maybe('url', l.url, 600); maybe('phone', l.phone, 40);
  maybe('email', l.email, 200);
  maybe('reason', l.reason, 1900);
  maybe('reply_draft', l.reply_draft, 1900); maybe('budget', l.budget, 100);
  // A date Notion cannot hold is dropped here, so Notion and the Sheet never disagree about it.
  const posted = isoDate(clip(l.posted, 40));
  if (posted) out.posted = posted;
  return out;
}

function props(l: LeadIn, key: string, isNew: boolean) {
  const p: { name: string; type: string; value: string }[] = [
    { name: 'Lead', type: 'title', value: l.name },
    { name: 'Tier', type: 'select', value: tierFor(l.score) },
    { name: 'Score', type: 'number', value: String(l.score) },
    { name: 'Category', type: 'select', value: l.category },
    { name: 'Service', type: 'rich_text', value: l.service },
    { name: 'Key', type: 'rich_text', value: key },
  ];
  const opt = (name: string, type: string, value?: string) => { if (value) p.push({ name, type, value }); };
  opt('Area', 'rich_text', l.area);
  opt('Source', 'select', l.source?.replace(/,/g, ' '));
  opt('URL', 'url', l.url);
  opt('Phone', 'phone_number', l.phone);
  opt('Email', 'email', l.email);
  opt('Posted', 'date', isoDate(l.posted));
  opt('Reason', 'rich_text', l.reason);
  opt('Reply draft', 'rich_text', l.reply_draft);
  opt('Budget', 'rich_text', l.budget);
  if (isNew) { p.push({ name: 'Status', type: 'select', value: 'New' }, { name: 'Found', type: 'date', value: new Date().toISOString().slice(0, 10) }); }
  return p;
}

const notionText = (p: any): string => ((p?.title ?? p?.rich_text ?? []) as any[]).map((t) => t?.plain_text ?? '').join('');

/** One Notion page back into the fields the CRM compares and mirrors. */
function leadFromRow(row: any): LeadIn | null {
  const p = row?.properties ?? {};
  const name = notionText(p.Lead);
  if (!name) return null;
  const lead: LeadIn = {
    name,
    category: (p.Category?.select?.name === 'Outdoor' ? 'Outdoor' : 'Handyman') as LeadIn['category'],
    service: notionText(p.Service),
    score: Number(p.Score?.number ?? 0),
  };
  const put = (field: keyof LeadIn, value: string) => { if (value) (lead as any)[field] = value; };
  put('area', notionText(p.Area));
  put('source', p.Source?.select?.name ?? '');
  put('url', p.URL?.url ?? '');
  put('phone', p.Phone?.phone_number ?? '');
  put('email', p.Email?.email ?? '');
  put('posted', p.Posted?.date?.start ?? '');
  put('reason', notionText(p.Reason));
  put('reply_draft', notionText(p['Reply draft']));
  put('budget', notionText(p.Budget));
  return lead;
}

async function findByKey(userId: string, dbId: string, key: string): Promise<{ id: string; lead: LeadIn } | null> {
  const r = unwrap(await run(userId, 'NOTION_QUERY_DATABASE_WITH_FILTER', { database_id: dbId, page_size: 1, filter: { property: 'Key', rich_text: { equals: key } } }));
  const row = (Array.isArray(r?.results) ? r.results : [])[0];
  if (!row?.id) return null;
  const lead = leadFromRow(row);
  return lead ? { id: String(row.id), lead } : { id: String(row.id), lead: { name: notionText(row?.properties?.Lead) || key, category: 'Handyman', service: '', score: 0 } };
}

const same = (a?: string, b?: string) => (a ?? '').trim() === (b ?? '').trim();

/** Which of the fields this call actually supplied differ from what Notion holds. Omitted fields never count. */
function changedFields(have: LeadIn, want: LeadIn): string[] {
  const fields: (keyof LeadIn)[] = ['name', 'category', 'service', 'score', 'area', 'source', 'url', 'phone', 'email', 'posted', 'reason', 'reply_draft', 'budget'];
  const out: string[] = [];
  for (const f of fields) {
    const w = want[f];
    if (w === undefined || w === '') continue;
    if (f === 'score') { if (Number(w) !== Number(have.score)) out.push(f); continue; }
    if (f === 'posted') { if (isoDate(String(w)) !== isoDate(have.posted)) out.push(f); continue; }
    if (!same(String(w), String(have[f] ?? ''))) out.push(f);
  }
  return out;
}

/** What Notion now holds: the incoming values over the previous ones, so the Sheet gets the whole lead. */
function merged(have: LeadIn | undefined, want: LeadIn): LeadIn {
  if (!have) return want;
  const out: LeadIn = { ...have, ...want };
  for (const f of Object.keys(have) as (keyof LeadIn)[]) if (want[f] === undefined) (out as any)[f] = have[f];
  return out;
}

export interface LeadRecord {
  name: string; key: string;
  notion: 'added' | 'updated' | 'unchanged' | 'failed';
  sheet: 'mirrored' | 'unchanged' | 'pending' | 'failed' | 'not_set_up';
  changed?: string[]; error?: string; detail?: string;
}

export interface UpsertResult {
  added: number; updated: number; unchanged: number; failed: { name: string; error: string }[];
  mirrored: number; pending: number; mirrorError: string | null; hot: string[];
  /** One row per lead in the batch, so a caller can say exactly what happened instead of trusting totals. */
  records: LeadRecord[];
}

/**
 * Add or update leads (max 25 per call), then mirror each one into its Sheet tab by Key.
 * An update writes every research field this call supplied, even when the score did not move; Status
 * and Found stay with whoever works the lead in Notion, and a field the caller left out keeps the
 * value already stored. A Sheet write that fails is queued and retried, never reported as done.
 */
export async function upsertLeads(userId: string, raw: unknown[]): Promise<UpsertResult> {
  const cfg = crmConfig(userId);
  if (!cfg) throw new Error('The leads CRM isn’t set up yet. Ask the user to connect Notion, then run leads_crm_setup with a Notion page.');
  const out: UpsertResult = { added: 0, updated: 0, unchanged: 0, failed: [], mirrored: 0, pending: 0, mirrorError: null, hot: [], records: [] };
  const seen = new Set<string>();
  const cache: TabCache = new Map();
  const live: Run = (u, s, a) => run(u, s, a);
  // Over the limit: reported back so the bot sends the rest in another call, never silently dropped.
  for (const r of raw.slice(25)) out.failed.push({ name: String((r as any)?.name ?? '?').slice(0, 80), error: 'over the 25-per-call limit: send it again in another call' });
  for (const r of raw.slice(0, 25)) {
    const lead = validateLead(r);
    if (typeof lead === 'string') { out.failed.push({ name: String((r as any)?.name ?? '?').slice(0, 80), error: lead }); continue; }
    const key = leadKey(lead);
    if (seen.has(key)) {
      out.unchanged++;
      out.records.push({ name: lead.name, key, notion: 'unchanged', sheet: 'unchanged', detail: 'repeated in this batch' });
      continue;
    }
    seen.add(key);
    const record: LeadRecord = { name: lead.name, key, notion: 'unchanged', sheet: 'not_set_up' };
    try {
      const have = await findByKey(userId, cfg.notionDatabaseId, key);
      let current: LeadIn;
      if (have) {
        const changed = changedFields(have.lead, lead);
        current = merged(have.lead, lead);
        if (changed.length) {
          // Status and Found belong to whoever works the lead in Notion: never touched on an update.
          await run(userId, 'NOTION_UPDATE_ROW_DATABASE', { row_id: have.id, properties: props(current, key, false) });
          out.updated++;
          record.notion = 'updated';
          record.changed = changed;
        } else {
          out.unchanged++;
          record.notion = 'unchanged';
        }
      } else {
        await run(userId, 'NOTION_INSERT_ROW_DATABASE', { database_id: cfg.notionDatabaseId, properties: props(lead, key, true) });
        out.added++;
        record.notion = 'added';
        current = lead;
      }
      if (tierFor(current.score) === 'Hot') out.hot.push(current.name);
      out.records.push(record);

      if (!cfg.sheetId) { record.sheet = 'not_set_up'; continue; }
      const token = claimMirror(userId, key, current);
      if (token === null) {
        // A retry holds this lead's lease: leave the write to it, with the newest payload queued.
        queueMirror(userId, key, current, 'a retry is applying this lead');
        out.pending++;
        record.sheet = 'pending';
        record.detail = 'queued behind a running retry';
        continue;
      }
      const m = await mirrorLead(live, userId, cfg.sheetId, current, key, cache);
      record.sheet = m.outcome === 'pending' ? 'pending' : m.outcome === 'failed' ? 'failed' : m.outcome;
      record.detail = m.detail;
      if (m.outcome === 'mirrored' || m.outcome === 'unchanged') {
        if (m.outcome === 'mirrored') out.mirrored++;
        finishMirror(userId, key, token);
      } else {
        // Never claimed as mirrored: the lead stays queued until a retry lands or gives up.
        out.pending++;
        out.mirrorError ??= m.error ?? m.detail;
        record.error = m.error;
        failMirror(userId, key, token, m.error ?? m.detail);
      }
    } catch (e: any) {
      const error = String(e?.message ?? e).slice(0, 200);
      out.failed.push({ name: lead.name, error });
      record.notion = 'failed';
      record.error = error;
      out.records.push(record);
    }
  }
  return out;
}

export interface LeadOut {
  name: string; tier: string; score: number | null; category: string; service: string; status: string; area: string; url: string | null;
  /** Only with `detail: true`: the research fields the list view leaves out. */
  reason?: string; reply_draft?: string; budget?: string; phone?: string; email?: string; posted?: string; found?: string;
}

/** The top leads, best score first, optionally only one tier or status. `detail` adds the research fields. */
export async function listLeads(userId: string, opts: { tier?: string; status?: string; limit?: number; detail?: boolean }): Promise<LeadOut[]> {
  const cfg = crmConfig(userId);
  if (!cfg) throw new Error('The leads CRM isn’t set up yet.');
  const and: any[] = [];
  if (opts.tier) and.push({ property: 'Tier', select: { equals: opts.tier } });
  if (opts.status) and.push({ property: 'Status', select: { equals: opts.status } });
  const r = unwrap(await run(userId, 'NOTION_QUERY_DATABASE_WITH_FILTER', {
    database_id: cfg.notionDatabaseId, page_size: Math.min(Math.max(opts.limit ?? 20, 1), 50),
    sorts: [{ property: 'Score', direction: 'descending' }],
    ...(and.length ? { filter: and.length === 1 ? and[0] : { and } } : {}),
  }));
  const text = (p: any) => (p?.title ?? p?.rich_text ?? []).map((t: any) => t?.plain_text ?? '').join('');
  return (Array.isArray(r?.results) ? r.results : []).map((row: any) => {
    const p = row?.properties ?? {};
    const base: LeadOut = { name: text(p.Lead), tier: p.Tier?.select?.name ?? '', score: p.Score?.number ?? null, category: p.Category?.select?.name ?? '', service: text(p.Service), status: p.Status?.select?.name ?? '', area: text(p.Area), url: p.URL?.url ?? null };
    if (!opts.detail) return base;
    // Backward compatible: the default answer stays lean; a refresh needs the fields it would otherwise overwrite blind.
    return {
      ...base,
      reason: text(p.Reason),
      reply_draft: text(p['Reply draft']),
      budget: text(p.Budget),
      phone: p.Phone?.phone_number ?? '',
      email: p.Email?.email ?? '',
      posted: p.Posted?.date?.start ?? '',
      found: p.Found?.date?.start ?? '',
    };
  });
}
