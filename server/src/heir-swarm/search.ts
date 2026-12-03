/**
 * Swappable public-web search. The default client uses DuckDuckGo's public JSON API, drops
 * blocked hosts, and obeys robots.txt. Tests inject a fake searcher and never hit the network.
 */

import { positiveInt } from './config.js';
import { urlBlockReason } from './safety.js';
import type { SourceType } from './types.js';

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  sourceType: SourceType;
}

export interface SearchAdapter {
  search(query: string, opts?: { limit?: number }): Promise<SearchHit[]>;
}

export interface FilteredHits {
  kept: SearchHit[];
  blocked: { url: string; reason: string }[];
}

const SOURCE_WORDS: { type: SourceType; re: RegExp }[] = [
  { type: 'obituary', re: /obituar/i },
  { type: 'probate_index', re: /probate|surrogate court|estate of/i },
  { type: 'opencorporates', re: /opencorporates/i },
  { type: 'business_filing', re: /secretary of state|business filing|articles of incorporation/i },
];

export function guessSourceType(query: string, url: string, title: string): SourceType {
  const blob = `${query} ${url} ${title}`;
  for (const item of SOURCE_WORDS) if (item.re.test(blob)) return item.type;
  return 'public_web';
}

export function filterHits(hits: SearchHit[]): FilteredHits {
  const kept: SearchHit[] = [];
  const blocked: { url: string; reason: string }[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    const reason = urlBlockReason(hit.url);
    if (reason) { blocked.push({ url: hit.url, reason }); continue; }
    if (seen.has(hit.url)) continue;
    seen.add(hit.url);
    kept.push(hit);
  }
  return { kept, blocked };
}

interface RobotRule { allow: boolean; path: string }
interface RobotGroup { agents: string[]; rules: RobotRule[] }

/** A small robots.txt check: the matching group for this agent (or *), longest path wins. */
export function robotsAllows(robotsTxt: string, pathname: string, agent = 'HeirSwarm'): boolean {
  const groups: RobotGroup[] = [];
  let current: RobotGroup | null = null;
  for (const line of robotsTxt.split(/\r?\n/)) {
    const stripped = line.replace(/#.*$/, '').trim();
    if (!stripped) { current = null; continue; }
    const idx = stripped.indexOf(':');
    if (idx < 0) continue;
    const key = stripped.slice(0, idx).trim().toLowerCase();
    const value = stripped.slice(idx + 1).trim();
    if (key === 'user-agent') {
      if (!current || current.rules.length) { current = { agents: [], rules: [] }; groups.push(current); }
      current.agents.push(value.toLowerCase());
    } else if ((key === 'allow' || key === 'disallow') && current && value) {
      current.rules.push({ allow: key === 'allow', path: value });
    }
  }
  const name = agent.toLowerCase();
  const specific = groups.filter((g) => g.agents.some((a) => a !== '*' && name.includes(a)));
  const star = groups.filter((g) => g.agents.includes('*'));
  const rules = (specific.length ? specific : star).flatMap((g) => g.rules);
  let best: { len: number; allow: boolean } | null = null;
  for (const rule of rules) {
    const rulePath = rule.path.endsWith('$') ? rule.path.slice(0, -1) : rule.path;
    const matches = rule.path.endsWith('$') ? pathname === rulePath : pathname.startsWith(rulePath);
    if (!matches) continue;
    if (!best || rulePath.length > best.len) best = { len: rulePath.length, allow: rule.allow };
  }
  return best ? best.allow : true;
}

export class RateLimiter {
  private next = 0;
  constructor(
    private minIntervalMs: number,
    private sleepFn: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    private nowFn: () => number = Date.now,
  ) {}

  async take(): Promise<void> {
    if (this.minIntervalMs <= 0) return;
    const now = this.nowFn();
    const wait = Math.max(0, this.next - now);
    this.next = Math.max(this.next, now) + this.minIntervalMs;
    if (wait) await this.sleepFn(wait);
  }
}

type FetchLike = (url: string, init?: { headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

const USER_AGENT = 'HeirSwarm/1.0 (public estate research; no contact)';

export function createPublicSearch(opts: {
  fetchImpl?: FetchLike;
  minIntervalMs?: number;
  limit?: number;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
} = {}): SearchAdapter {
  const doFetch: FetchLike = opts.fetchImpl ?? (async (url, init) => {
    const res = await fetch(url, { headers: init?.headers });
    return { ok: res.ok, status: res.status, text: () => res.text() };
  });
  const limiter = new RateLimiter(opts.minIntervalMs ?? 2000, opts.sleepFn, opts.nowFn);
  const robotsCache = new Map<string, string>();

  async function robotsFor(url: string): Promise<string> {
    const origin = new URL(url).origin;
    const cached = robotsCache.get(origin);
    if (cached !== undefined) return cached;
    await limiter.take();
    try {
      const res = await doFetch(`${origin}/robots.txt`, { headers: { 'User-Agent': USER_AGENT, Accept: 'text/plain' } });
      const text = res.ok ? await res.text() : '';
      robotsCache.set(origin, text);
      return text;
    } catch {
      robotsCache.set(origin, '');
      return '';
    }
  }

  return {
    async search(query, searchOpts) {
      const limit = Math.min(searchOpts?.limit ?? opts.limit ?? 5, 5);
      await limiter.take();
      const endpoint = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
      let data: { AbstractURL?: string; AbstractText?: string; Heading?: string; RelatedTopics?: unknown[] };
      try {
        const res = await doFetch(endpoint, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' } });
        if (!res.ok) return [];
        data = JSON.parse(await res.text()) as typeof data;
      } catch {
        return [];
      }
      const raw: SearchHit[] = [];
      const push = (title: string, url: string, snippet: string) => {
        if (!url) return;
        raw.push({ title: title || url, url, snippet: snippet.slice(0, 500), sourceType: guessSourceType(query, url, title) });
      };
      if (data.AbstractURL) push(data.Heading || query, data.AbstractURL, data.AbstractText || '');
      const topics = Array.isArray(data.RelatedTopics) ? data.RelatedTopics : [];
      for (const topic of topics) {
        if (!topic || typeof topic !== 'object') continue;
        const row = topic as { Text?: string; FirstURL?: string; Topics?: { Text?: string; FirstURL?: string }[] };
        if (row.FirstURL) push(row.Text || '', row.FirstURL, row.Text || '');
        for (const nested of row.Topics ?? []) if (nested.FirstURL) push(nested.Text || '', nested.FirstURL, nested.Text || '');
      }
      const { kept } = filterHits(raw);
      const allowed: SearchHit[] = [];
      for (const hit of kept) {
        if (allowed.length >= limit) break;
        const robots = await robotsFor(hit.url);
        if (!robotsAllows(robots, new URL(hit.url).pathname)) continue;
        allowed.push(hit);
      }
      return allowed;
    },
  };
}

export function createSearchAdapter(env: NodeJS.ProcessEnv, fetchImpl?: FetchLike): SearchAdapter {
  if ((env.HEIR_SEARCH_ADAPTER ?? 'public') === 'mock') return { async search() { return []; } };
  return createPublicSearch({ fetchImpl, minIntervalMs: positiveInt(env, 'HEIR_SEARCH_MIN_INTERVAL_MS', 2000) });
}
