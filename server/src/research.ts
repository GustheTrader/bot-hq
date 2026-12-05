import { db, now } from './db.js';
import { env } from './env.js';
import { ownsComputer } from './computer-owner.js';

/**
 * Research sources for the Research Lab, called by Bot HQ so no key ever reaches a bot:
 *
 *   Consensus (CONSENSUS_API_KEY)   semantic search over 400M+ papers, with study type, sample size and a takeaway
 *   Firecrawl Research Index        papers, passages and citations, free, through Firecrawl Alexandria
 *   Firecrawl Alexandria            a catalogue of data providers: finding tools is free, running one may cost credits
 *
 * Only accounts that own this computer, or are named in RESEARCH_EMAILS, get these: never the demo or other outside
 * accounts, because the calls spend the owner's credits. Every call is logged in research_usage.
 */

db.exec(`
CREATE TABLE IF NOT EXISTS research_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  bot_id TEXT,
  source TEXT NOT NULL,
  what TEXT NOT NULL DEFAULT '',
  credits REAL NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 1,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS research_usage_user ON research_usage(user_id, at);
`);

const FIRECRAWL = 'https://api.firecrawl.dev/v2';
const CONSENSUS = 'https://api.consensus.app/v1';
const consensusKey = () => (process.env.CONSENSUS_API_KEY ?? '').trim();
/** Most Firecrawl credits one Alexandria tool run may cost without a person raising it (0 = free tools only). */
const maxCredits = () => Math.max(0, Number(process.env.RESEARCH_MAX_CREDITS ?? 0) || 0);

type Fetch = typeof fetch;
let doFetch: Fetch = (...a) => fetch(...a);
/** Tests swap the network for a fake. */
export function setResearchFetchForTests(f: Fetch | null) { doFetch = f ?? ((...a) => fetch(...a)); }

export class ResearchError extends Error {}

export const researchSourcesReady = () => ({ consensus: !!consensusKey(), firecrawl: !!env.firecrawlKey });

/** Whether this account may use the research sources (and the Research Lab). */
/** For a web request: the workspace (its id) must be allowed, and so must the signed-in person (a member's actorId). */
export function researchAllowedFor(u: { id: string; actorId?: string }): boolean {
  return researchAllowed(u.id) && (!u.actorId || u.actorId === u.id || researchAllowed(u.actorId));
}

export function researchAllowed(userId: string): boolean {
  const e = String((db.prepare('SELECT email FROM users WHERE id=?').get(userId) as any)?.email ?? '').toLowerCase();
  if (!e || (env.demoEmail && e === env.demoEmail)) return false;
  if (ownsComputer(userId)) return true;
  const allow = (process.env.RESEARCH_EMAILS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return allow.includes(e);
}

export interface UseCtx { userId: string; botId?: string | null }

function logUse(ctx: UseCtx, source: string, what: string, credits: number, ok: boolean) {
  db.prepare('INSERT INTO research_usage(user_id,bot_id,source,what,credits,ok,at) VALUES (?,?,?,?,?,?,?)')
    .run(ctx.userId, ctx.botId ?? null, source, what.slice(0, 200), credits, ok ? 1 : 0, now());
}

export function usageSummary(userId: string, days = 30) {
  const since = now() - days * 86_400_000;
  return db.prepare('SELECT source, COUNT(*) calls, SUM(credits) credits, SUM(1-ok) failed FROM research_usage WHERE user_id=? AND at>? GROUP BY source ORDER BY calls DESC').all(userId, since) as { source: string; calls: number; credits: number; failed: number }[];
}

// ---------- Firecrawl / Alexandria ----------

async function firecrawl(path: string, body: unknown, timeoutMs = 60_000): Promise<any> {
  if (!env.firecrawlKey) throw new ResearchError('Firecrawl is not set up on this server (FIRECRAWL_API_KEY).');
  const res = await doFetch(`${FIRECRAWL}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.firecrawlKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data: any = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  if (res.status === 402) throw new ResearchError('Firecrawl is out of credits.');
  if (res.status === 429) throw new ResearchError('Firecrawl is rate limited; wait a minute and try again.');
  if (!res.ok || data?.success === false) throw new ResearchError(`Firecrawl failed (${res.status}): ${String(data?.error ?? text).slice(0, 200)}`);
  return data;
}

/** Run one Alexandria capability; returns its data, or throws its error. */
async function alexandria(provider: string, capability: string, options: Record<string, unknown>): Promise<{ data: any; credits: number }> {
  const r = await firecrawl('/scrape', { alexandria: { provider, capability, options } }, 90_000);
  const item = r?.data?.alexandria?.[0];
  if (!item) throw new ResearchError('Alexandria returned nothing.');
  if (item.error) {
    const code = String(item.error.code ?? '');
    if (code === 'THIRD_PARTY_DATA_TERMS_REQUIRED') throw new ResearchError('This provider needs its data terms accepted by a Firecrawl admin first. Pick another provider.');
    throw new ResearchError(`${provider}/${capability}: ${String(item.error.message ?? code).slice(0, 300)}`);
  }
  return { data: item.data, credits: Number(item.creditsCost ?? r?.data?.creditsCost ?? 0) || 0 };
}

export interface Paper {
  source: 'consensus' | 'research-index';
  id: string;
  title: string;
  year?: number;
  authors?: string[];
  journal?: string;
  doi?: string;
  url?: string;
  studyType?: string;
  sampleSize?: number;
  citations?: number;
  takeaway?: string;
  passage?: string;
  abstract?: string;
}

const clip = (s: unknown, n: number) => (typeof s === 'string' ? s.slice(0, n) : undefined);

/** Papers from the free Firecrawl Research Index. */
export async function indexSearch(ctx: UseCtx, query: string, k = 8): Promise<Paper[]> {
  const q = String(query ?? '').trim();
  if (!q) throw new ResearchError('Give a question or topic.');
  try {
    const { data, credits } = await alexandria('firecrawl-research-index', 'search', { query: q.slice(0, 500), k: Math.min(Math.max(Math.round(k) || 8, 1), 20) });
    logUse(ctx, 'research-index', q, credits, true);
    return (Array.isArray(data?.results) ? data.results : []).map((p: any): Paper => {
      const doi = Array.isArray(p?.ids?.doi) ? p.ids.doi[0] : undefined;
      const year = Number(String(p?.createdDate ?? '').slice(0, 4)) || undefined;
      return {
        source: 'research-index', id: String(p.paperId ?? ''), title: String(p.title ?? '').slice(0, 300), year,
        authors: Array.isArray(p.authors) ? p.authors.slice(0, 6).map(String) : undefined, doi,
        url: doi ? `https://doi.org/${doi}` : undefined, passage: clip(p.passage, 1200), abstract: clip(p.abstract, 1500),
      };
    }).filter((p: Paper) => p.id && p.title);
  } catch (e) { logUse(ctx, 'research-index', q, 0, false); throw e; }
}

/** Passages of one Research Index paper that answer a question. */
export async function indexRead(ctx: UseCtx, paperId: string, query: string, k = 4): Promise<string[]> {
  if (!/^[A-Za-z0-9:._-]{1,80}$/.test(String(paperId ?? ''))) throw new ResearchError('Give a paperId from papers_search (Research Index results).');
  try {
    const { data, credits } = await alexandria('firecrawl-research-index', 'read', { paperId, query: String(query ?? '').slice(0, 500), k: Math.min(Math.max(Math.round(k) || 4, 1), 12) });
    logUse(ctx, 'research-index', `read ${paperId}`, credits, true);
    const list = Array.isArray(data?.passages) ? data.passages : Array.isArray(data?.results) ? data.results : [];
    return list.map((x: any) => String(x?.text ?? x?.passage ?? x ?? '').slice(0, 1500)).filter(Boolean);
  } catch (e) { logUse(ctx, 'research-index', `read ${paperId}`, 0, false); throw e; }
}

// ---------- Consensus ----------

let consensusNext = 0;
/** Consensus allows one request a second. */
async function consensusTurn() {
  const wait = consensusNext - Date.now();
  consensusNext = Math.max(Date.now(), consensusNext) + 1100;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

export interface ConsensusFilters { year_min?: number; study_types?: string; human?: boolean; sample_size_min?: number; medical_mode?: boolean }

export async function consensusSearch(ctx: UseCtx, query: string, f: ConsensusFilters = {}): Promise<Paper[]> {
  const key = consensusKey();
  if (!key) throw new ResearchError('Consensus is not set up on this server (CONSENSUS_API_KEY).');
  const q = String(query ?? '').trim();
  if (!q) throw new ResearchError('Give a question or topic.');
  const params = new URLSearchParams({ query: q.slice(0, 500) });
  if (Number(f.year_min) > 1900) params.set('year_min', String(Math.round(Number(f.year_min))));
  if (f.study_types && /^[a-z ,-]{2,200}$/i.test(f.study_types)) params.set('study_types', f.study_types);
  if (f.human) params.set('human', 'true');
  if (Number(f.sample_size_min) > 0) params.set('sample_size_min', String(Math.round(Number(f.sample_size_min))));
  if (f.medical_mode) params.set('medical_mode', 'true');
  await consensusTurn();
  const res = await doFetch(`${CONSENSUS}/search?${params}`, { headers: { 'x-api-key': key }, signal: AbortSignal.timeout(60_000) }).catch((e) => e as Error);
  if (res instanceof Error || !res.ok) {
    logUse(ctx, 'consensus', q, 0, false);
    if (res instanceof Error) throw new ResearchError(`Consensus did not answer: ${res.message}`);
    if (res.status === 401 || res.status === 403) throw new ResearchError('Consensus refused the saved key.');
    if (res.status === 429) throw new ResearchError('Consensus is rate limited or out of calls this month.');
    throw new ResearchError(`Consensus failed (${res.status}).`);
  }
  const data: any = await res.json().catch(() => null);
  if (!data || !Array.isArray(data.results)) { logUse(ctx, 'consensus', q, 0, false); throw new ResearchError('Consensus sent an answer that could not be read.'); }
  logUse(ctx, 'consensus', q, 1, true);
  return (Array.isArray(data?.results) ? data.results : []).map((p: any, i: number): Paper => ({
    source: 'consensus', id: String(p.doi ?? p.url ?? `c${i}`), title: String(p.title ?? '').slice(0, 300),
    year: Number(p.publish_year) || undefined, authors: Array.isArray(p.authors) ? p.authors.slice(0, 6).map(String) : undefined,
    journal: clip(p.journal_name, 200), doi: clip(p.doi, 200), url: clip(p.url, 500) ?? (p.doi ? `https://doi.org/${p.doi}` : undefined),
    studyType: clip(p.study_type, 60), sampleSize: Number(p.sample_size) || undefined, citations: Number(p.citation_count) || undefined,
    takeaway: clip(p.takeaway, 600), abstract: clip(p.abstract, 1500),
  })).filter((p: Paper) => p.title);
}

/** Papers for a question: Consensus when it is set up (and asked for), the free Research Index otherwise or as well. */
export async function papersSearch(ctx: UseCtx, query: string, opts: { source?: 'auto' | 'consensus' | 'index' | 'both'; limit?: number } & ConsensusFilters = {}): Promise<Paper[]> {
  const src = opts.source ?? 'auto';
  const useConsensus = src === 'consensus' || src === 'both' || (src === 'auto' && !!consensusKey());
  const useIndex = src === 'index' || src === 'both' || (src === 'auto' && !useConsensus);
  const out: Paper[] = [];
  const errors: string[] = [];
  if (useConsensus) { try { out.push(...(await consensusSearch(ctx, query, opts)).slice(0, opts.limit ?? 10)); } catch (e) { errors.push((e as Error).message); } }
  if (useIndex || (useConsensus && !out.length)) { try { out.push(...await indexSearch(ctx, query, opts.limit ?? 8)); } catch (e) { errors.push((e as Error).message); } }
  if (!out.length && errors.length) throw new ResearchError(errors.join(' · '));
  return out;
}

// ---------- Alexandria catalogue ----------

export interface AlexTool { provider: string; capability: string; description: string; credits?: number | null; perRecord?: boolean; options?: unknown }

/** Find Alexandria tools for a need. Free. */
export async function alexandriaFind(ctx: UseCtx, query: string): Promise<AlexTool[]> {
  const q = String(query ?? '').trim();
  if (!q) throw new ResearchError('Say what kind of data you need.');
  const r = await firecrawl('/search', { query: q.slice(0, 500), sources: ['alexandria'], limit: 10 });
  logUse(ctx, 'alexandria', `find ${q}`, 0, true);
  return (Array.isArray(r?.data?.tools) ? r.data.tools : []).slice(0, 10).map((t: any) => ({ provider: String(t.provider), capability: String(t.capability), description: String(t.description ?? '').slice(0, 600) }));
}

/** One tool's inputs and listed price. Free. */
export async function alexandriaInspect(ctx: UseCtx, provider: string, capability: string): Promise<AlexTool | null> {
  const { data } = await alexandria('firecrawl', 'find-tools', { providers: [provider], capabilities: [capability], level: 'tools', expand: ['options'], limit: 1 });
  logUse(ctx, 'alexandria', `inspect ${provider}/${capability}`, 0, true);
  const it = Array.isArray(data?.items) ? data.items.find((x: any) => x?.provider === provider && x?.capability === capability) : null;
  if (!it) return null;
  return { provider, capability, description: String(it.description ?? '').slice(0, 600), credits: it.creditsCost ?? null, perRecord: !!it.perRecord, options: it.options };
}

/**
 * Run an Alexandria tool. Its listed price is checked first: a tool with no listed price, or billed per record, or
 * costing more than RESEARCH_MAX_CREDITS (0 unless the owner raised it) is refused.
 */
export async function alexandriaRun(ctx: UseCtx, provider: string, capability: string, options: Record<string, unknown>): Promise<{ data: unknown; credits: number }> {
  if (!/^[a-z0-9][a-z0-9.-]{0,80}$/.test(provider) || !/^[a-z0-9][a-z0-9/_.-]{0,120}$/.test(capability)) throw new ResearchError('Give provider and capability exactly as alexandria_find returned them.');
  if (!options || typeof options !== 'object' || Array.isArray(options) || JSON.stringify(options).length > 24_000) throw new ResearchError('options must be a JSON object under 24 KB.');
  const tool = await alexandriaInspect(ctx, provider, capability);
  if (!tool) throw new ResearchError('No such Alexandria tool.');
  if (tool.credits === null || tool.credits === undefined) throw new ResearchError('This tool lists no price, so it is not run.');
  if (tool.perRecord) throw new ResearchError('This tool is billed per record, which has no cap, so it is not run.');
  if (Number(tool.credits) > maxCredits()) throw new ResearchError(`This tool costs ${tool.credits} credits a call; the limit here is ${maxCredits()} (RESEARCH_MAX_CREDITS). Use a free tool, or ask the owner.`);
  try {
    const r = await alexandria(provider, capability, options);
    logUse(ctx, 'alexandria', `run ${provider}/${capability}`, r.credits, true);
    return r;
  } catch (e) { logUse(ctx, 'alexandria', `run ${provider}/${capability}`, 0, false); throw e; }
}

/** A paper as a few lines an agent can read and cite. */
export function paperLine(p: Paper, i: number): string {
  const meta = [p.year, p.journal, p.studyType, p.sampleSize ? `n=${p.sampleSize}` : '', p.citations ? `${p.citations} citations` : ''].filter(Boolean).join(' · ');
  const body = p.takeaway ?? p.passage ?? p.abstract?.slice(0, 500) ?? '';
  return `${i + 1}. ${p.title}${meta ? ` (${meta})` : ''}\n${p.url ?? ''}${p.source === 'research-index' ? `\npaperId: ${p.id}` : ''}${body ? `\n${body}` : ''}`;
}
