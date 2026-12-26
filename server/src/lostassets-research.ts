import { db } from './db.js';
import { freeChat, OutOfRoom } from './free-llm.js';
import { webRead, webSearch, webSearchEnabled, type SearchHit } from './websearch.js';
import { activeProfile } from './research-rsi.js';
import { urlBlockReason } from './heir-swarm/safety.js';
import { around, askModel, namesOwner, plainText, queriesFor, rankHits, readAnswer, type Answer, type Chat, type Lead, type Source } from './heir-research.js';

/**
 * Runs the research people ask for in the Lost Assets CRM. The CRM (a service of its own) keeps the queue, the leads
 * and the findings; Bot HQ has the search and model keys, so it takes one job at a time, looks, and hands the findings
 * back. Nothing about a lead is written to Bot HQ's own database or its log.
 *
 * What leaves this computer: the owner's name, city and state (to the search service), and those with the holder and
 * the property type (to the model), beside the text of the public pages. The CRM gives this no street address, property
 * ID or balance, so none of those leave with it.
 */

const MAX_PAGES = 4, PAGE_CHARS = 3000, RETRY_MS = 60_000, CHECK_MS = 5 * 60_000;

type Tools = { chat: Chat; search: typeof webSearch; read: typeof webRead; ready: () => boolean };
const REAL: Tools = { chat: freeChat, search: webSearch, read: webRead, ready: webSearchEnabled };
let tools = REAL;
export function setLostassetsResearchForTests(t: Partial<Tools> | null) { tools = t ? { ...REAL, ...t } : REAL; }

async function crm<T>(path: string, body: object): Promise<T> {
  const res = await fetch(`${(process.env.LOSTASSETS_URL ?? '').replace(/\/+$/, '')}/internal/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-lostassets-key': process.env.LOSTASSETS_KEY ?? '', 'x-lostassets-role': 'runner' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`The CRM answered ${res.status}.`);
  return res.json() as Promise<T>;
}

/** How people judged earlier findings: counts by prompt version and by reason, no names. Null when it can't be had. */
export async function findingsQuality(): Promise<{ profiles: Record<string, { confirmed: number; rejected: number }>; reasons: Record<string, number> } | null> {
  if (!process.env.LOSTASSETS_URL) return null;
  return crm<any>('quality', {}).catch(() => null);
}

/** Pages about the lead: found by search, read in full where the site allows it, else as the search showed them. */
export async function gather(l: Lead): Promise<Source[]> {
  const found = await Promise.allSettled(queriesFor(l).map((query) => tools.search({ query, limit: 6 })));
  const ok = found.filter((r): r is PromiseFulfilledResult<SearchHit[]> => r.status === 'fulfilled');
  if (!ok.length) throw (found[0] as PromiseRejectedResult).reason;
  const pages = await Promise.all(rankHits(l, ok.flatMap((r) => r.value), MAX_PAGES).map(async (h) => {
    const page = await tools.read(h.url).catch(() => null), text = plainText(page?.text ?? '');
    // A link can lead on to a site that is never used (people-search, claim portals).
    if (page && urlBlockReason(page.url)) return { url: h.url, title: '', text: '' };
    // A page that turned out not to name the owner (a list, a sign-in wall) says less than its search result did.
    const useful = namesOwner(`${page?.title ?? ''}\n${text}`, l);
    return { url: useful ? page!.url : h.url, title: (page?.title || h.title).slice(0, 200), text: useful ? around(text, l, PAGE_CHARS) : plainText(h.snippet) };
  }));
  return pages.filter((p) => p.text).map((p, i) => ({ id: `S${i + 1}`, ...p }));
}

/**
 * Asks once more with more room, on the same pages, when the model used its allowance thinking: a retry of the whole job
 * would pay for its searches again. Only here: a Research Lab experiment has a token budget of its own.
 */
const roomyChat: Chat = async (messages, opts) => {
  try { return await tools.chat(messages, opts); } catch (e) {
    if (!(e instanceof OutOfRoom)) throw e;
    return tools.chat(messages, { ...opts, maxTokens: 16_000 });
  }
};

export async function researchLead(l: Lead, guidance: string): Promise<Answer & { sources: number }> {
  const sources = await gather(l);
  if (!sources.length) return { ownerStatus: 'unknown', summary: '', findings: [], dropped: 0, sources: 0 };
  return { ...readAnswer(await askModel(roomyChat, guidance, l, sources), l, sources), sources: sources.length };
}

/** The promoted 'heirs' prompt of the account that owns this computer, or the built-in one. */
function guidance(): { text: string; label: string } {
  const owner = db.prepare("SELECT user_id FROM bots WHERE engine='primary' LIMIT 1").get() as { user_id: string } | undefined;
  const p = activeProfile(owner?.user_id ?? '', 'heirs');
  return { text: p.profile.systemPrompt, label: p.id ?? 'base' };
}

type Job = { id: string; claim: string; lead: Lead };
let started = false, busy = false, again = false, restarted = true;

/** Only the server that runs schedules does research, like the Research Lab. */
export function startLostassetsResearch() {
  if (started || !process.env.LOSTASSETS_URL) return;
  started = true;
  // Also looks now and then, for jobs left when the CRM was down or this server was replaced.
  setInterval(kickLostassetsResearch, CHECK_MS).unref();
  kickLostassetsResearch();
}
export function kickLostassetsResearch() { if (started) void pump(); }

/** Works through the queue. Answers when it is empty, or after a failure worth waiting for. */
export async function pump(): Promise<void> {
  if (busy) { again = true; return; }
  busy = true;
  try {
    do {
      again = false;
      for (;;) {
        const { job } = await crm<{ job: Job | null }>('claim', { restarted });
        restarted = false;
        if (!job) break;
        const g = guidance(), base = { id: job.id, claim: job.claim, profile: job.lead.kind === 'business' ? 'business' : g.label };
        if (!tools.ready()) { await crm('finish', { ...base, error: 'Web search is not set up on this server (FIRECRAWL_API_KEY).' }); continue; }
        try {
          await crm('finish', { ...base, ...(await researchLead(job.lead, g.text)) });
        } catch (e) {
          // The reason goes to the person who asked, in the CRM. The log gets no name.
          console.warn('[lost-assets] a research job failed');
          await crm('finish', { ...base, error: String((e as Error)?.message ?? e).slice(0, 300), retry: true });
          setTimeout(kickLostassetsResearch, RETRY_MS).unref();
          return;
        }
      }
    } while (again);
  } catch (e) {
    console.warn('[lost-assets] research:', (e as Error).message);
  } finally { busy = false; }
}
