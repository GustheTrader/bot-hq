import net from 'node:net';
import { readCapped } from './lib/read-capped.js';

/**
 * Cloudflare's AI tools (docs/CLOUDFLARE.md), all with one account id and one token:
 *
 *   Workers AI   draws avatars (routes-avatars.ts) and is the last backup for the free model (free-llm.ts)
 *   Browser Run  reads a page when Firecrawl can't, and takes screenshots for the bots
 *   AI Gateway   counts the Workers AI requests, when CLOUDFLARE_AI_GATEWAY names a gateway
 *
 * Off until CLOUDFLARE_AI_ACCOUNT_ID and CLOUDFLARE_AI_TOKEN are set. The token stays on this server.
 */

const API = 'https://api.cloudflare.com/client/v4/accounts';
const val = (name: string) => (process.env[name] ?? '').trim();

type Fetch = typeof fetch;
let doFetch: Fetch = (...a) => fetch(...a);
/** Tests swap the network for a fake. */
export function setCloudflareFetchForTests(f: Fetch | null) { doFetch = f ?? ((...a) => fetch(...a)); }
let sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Tests skip the real waiting. */
export function setCloudflareSleepForTests(f: ((ms: number) => Promise<void>) | null) { sleep = f ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))); }

function account(): { base: string; token: string } | null {
  const id = val('CLOUDFLARE_AI_ACCOUNT_ID'), token = val('CLOUDFLARE_AI_TOKEN');
  return id && token ? { base: `${API}/${encodeURIComponent(id)}`, token } : null;
}
export const cloudflareReady = () => !!account();

// ---------- Workers AI ----------

/** The gateway that counts requests, or '' for none. */
const gateway = () => { const g = val('CLOUDFLARE_AI_GATEWAY'); return /^[A-Za-z0-9_-]{1,64}$/.test(g) ? g : ''; };

/** Counts the request in the gateway, but never stores what was said there, and never answers from its cache. */
const gatewayHeaders = (): Record<string, string> => (gateway()
  ? { 'cf-aig-gateway-id': gateway(), 'cf-aig-collect-log-payload': 'false', 'cf-aig-skip-cache': 'true' }
  : {});

/** The open model that draws avatars (routes-avatars.ts). */
export const AVATAR_MODEL = '@cf/black-forest-labs/flux-1-schnell';

/** Where a Workers AI model is called, and with what headers. Null when Cloudflare is not set up. */
export function workersAi(model: string): { url: string; headers: Record<string, string> } | null {
  const a = account();
  return a && { url: `${a.base}/ai/run/${model}`, headers: { Authorization: `Bearer ${a.token}`, 'Content-Type': 'application/json', ...gatewayHeaders() } };
}

/** The backup chat model: an open model hosted by Cloudflare itself (@cf/…), never another company's billed through it. */
const DEFAULT_MODEL = '@cf/zai-org/glm-4.7-flash';
export function backupModel(): string | null {
  const m = val('CLOUDFLARE_AI_MODEL') || DEFAULT_MODEL;
  return account() && /^@cf\/\w[\w.-]*\/\w[\w.-]*$/.test(m) ? m : null; // e.g. "none" turns the backup off
}

/** The backup model as an OpenAI-style target for free-llm.ts. */
export function backupTarget(): { name: string; url: string; key: string; model: string; headers: Record<string, string> } | null {
  const a = account(), model = backupModel();
  return a && model ? { name: 'cloudflare', url: `${a.base}/ai/v1`, key: a.token, model, headers: gatewayHeaders() } : null;
}

// ---------- Browser Run ----------

const MAX_PAGE_JSON = 5 * 1024 * 1024;
const MAX_SHOT = 10 * 1024 * 1024;

const PRIVATE = new net.BlockList();
for (const [a, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) PRIVATE.addSubnet(a, bits, 'ipv4');
for (const [a, bits] of [['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) PRIVATE.addSubnet(a, bits, 'ipv6');

/** This computer, a private network, or a name that only exists on one. URL has already turned 0x7f.1 and the like into 127.0.0.1. */
function privateHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  const v = net.isIP(h);
  if (v) return PRIVATE.check(h, v === 6 ? 'ipv6' : 'ipv4'); // an IPv4 address inside an IPv6 one is checked as IPv4
  return !h.includes('.') || /\.(localhost|local|internal|lan|home\.arpa)$/.test(h);
}

/** A public http(s) address without a login in it. The page is opened from Cloudflare, so a private name that slips through still reaches nothing here. */
export function pageUrl(raw: unknown): URL {
  let u: URL;
  try { u = new URL(String(raw ?? '').trim()); } catch { throw new Error('Give a full http(s) link.'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Give a full http(s) link.');
  if (u.username || u.password) throw new Error('Give the link without a user name or password in it.');
  if (privateHost(u.hostname)) throw new Error('Give a public web address. Pages on this computer or a private network can\'t be opened from here.');
  return u;
}

async function browser(what: 'markdown' | 'screenshot', body: Record<string, unknown>): Promise<Response> {
  const a = account();
  if (!a) throw new Error('Cloudflare’s browser is not set up on this server.');
  for (let attempt = 0; ; attempt++) {
    const res = await doFetch(`${a.base}/browser-rendering/${what}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${a.token}`, 'Content-Type': 'application/json' },
      // Not bestAttempt: with it, an address that does not exist comes back as a picture of the browser's error page.
      body: JSON.stringify({ ...body, gotoOptions: { waitUntil: 'load', timeout: 45_000 } }),
      signal: AbortSignal.timeout(75_000),
    });
    if (res.ok) return res;
    // The free plan takes one request every 10 seconds: wait as asked, once.
    if (res.status === 429 && attempt === 0) {
      await res.body?.cancel().catch(() => {});
      const s = Number(res.headers.get('retry-after'));
      await sleep(Math.min(s > 0 ? s : 10, 20) * 1000);
      continue;
    }
    const text = (await readCapped(res, 20_000)).toString('utf8');
    let why = '';
    try { why = String(JSON.parse(text)?.errors?.[0]?.message ?? ''); } catch { /* not JSON */ }
    if (res.status === 429) throw new Error('Cloudflare’s browser is busy or today’s free minutes are used up.');
    if (res.status === 401 || res.status === 403) throw new Error('Cloudflare refused the key: it needs the “Browser Run: Edit” permission.');
    throw new Error(`Cloudflare’s browser could not open it (${res.status})${why ? `: ${why.slice(0, 200)}` : ''}`);
  }
}

/** One page as markdown, opened in a real browser. */
export async function browserRead(u: URL): Promise<{ url: string; title: string; text: string }> {
  const raw = await readCapped(await browser('markdown', { url: u.toString(), rejectResourceTypes: ['image', 'media', 'font'] }), MAX_PAGE_JSON);
  let data: any;
  try { data = JSON.parse(raw.toString('utf8')); } catch { throw new Error('Cloudflare’s browser sent an unreadable answer (or the page is too long).'); }
  const status = Number(data?.meta?.status) || 0;
  if (status >= 400) throw new Error(`The page answered ${status}.`);
  // The page's metadata comes first, between --- lines: the title is taken from meta, the rest is not content.
  const text = String(data?.result ?? '').replace(/^---\n[\s\S]*?\n---\n+/, '').trim();
  if (!text) throw new Error('The page had no readable text.');
  return { url: String(data?.meta?.finalUrl || u), title: String(data?.meta?.title ?? ''), text };
}

/** A JPEG of the page: the first screen, or all of it. */
export async function browserScreenshot(u: URL, fullPage = false): Promise<Buffer> {
  const res = await browser('screenshot', { url: u.toString(), viewport: { width: 1280, height: 800 }, screenshotOptions: { type: 'jpeg', quality: 75, fullPage } });
  const img = await readCapped(res, MAX_SHOT + 1);
  if (img.length > MAX_SHOT) throw new Error('That screenshot is too large. Take the first screen only.');
  if (img[0] !== 0xff || img[1] !== 0xd8) throw new Error('Cloudflare’s browser did not return a picture.');
  return img;
}

// ---------- status and usage (Settings → Models) ----------

export interface CloudflareUsage { requests: number; failed: number; tokens: number; cost: number; /** Only the latest requests were counted. */ more: boolean }
export interface CloudflareStatus { ready: boolean; model: string | null; gateway: string | null; usage: CloudflareUsage | null; usageError: string | null }

const LOG_PAGES = 4, PER_PAGE = 50;
let usageCache: { at: number; usage: CloudflareUsage } | null = null;

/** The last 24 hours in the gateway's log, newest first: counts only, at most 200 requests. */
async function usage(): Promise<CloudflareUsage> {
  if (usageCache && Date.now() - usageCache.at < 60_000) return usageCache.usage;
  const a = account()!;
  const since = Date.now() - 24 * 3_600_000;
  const out: CloudflareUsage = { requests: 0, failed: 0, tokens: 0, cost: 0, more: true };
  for (let page = 1; page <= LOG_PAGES && out.more; page++) {
    const res = await doFetch(`${a.base}/ai-gateway/gateways/${gateway()}/logs?per_page=${PER_PAGE}&page=${page}&order_by=created_at&order_by_direction=desc`, {
      headers: { Authorization: `Bearer ${a.token}` }, signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401 || res.status === 403) throw new Error('The key needs the “AI Gateway: Read” permission to show usage.');
    if (res.status === 404) throw new Error(`There is no gateway named “${gateway()}” in this Cloudflare account.`);
    const data: any = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(data?.result)) throw new Error(`Cloudflare did not return the usage (${res.status}).`);
    for (const r of data.result) {
      if (!(Date.parse(r?.created_at) >= since)) { out.more = false; break; }
      out.requests++;
      if (r.success === false) out.failed++;
      out.tokens += (Number(r.tokens_in) || 0) + (Number(r.tokens_out) || 0);
      out.cost += Number(r.cost) || 0;
    }
    if (data.result.length < PER_PAGE) out.more = false;
  }
  usageCache = { at: Date.now(), usage: out };
  return out;
}
export function clearUsageCacheForTests() { usageCache = null; }

export async function cloudflareStatus(): Promise<CloudflareStatus> {
  const s: CloudflareStatus = { ready: cloudflareReady(), model: backupModel(), gateway: cloudflareReady() ? gateway() || null : null, usage: null, usageError: null };
  if (s.gateway) {
    try { s.usage = await usage(); } catch (e) { s.usageError = e instanceof Error ? e.message : String(e); }
  }
  return s;
}

const TESTS = ['model', 'browser', 'avatar'] as const;
type CloudflareTest = (typeof TESTS)[number];
export const isCloudflareTest = (v: unknown): v is CloudflareTest => TESTS.includes(v as CloudflareTest);

const modelRefusal = (status: number, data: any) => (status === 401 || status === 403
  ? 'Cloudflare refused the key: it needs the “Workers AI: Read” permission.'
  : `Cloudflare answered ${status}: ${String(data?.errors?.[0]?.message ?? data?.error?.message ?? '').slice(0, 200)}`);

/** One small real call, to show that the key works for that tool. */
export async function testCloudflare(what: CloudflareTest): Promise<{ ok: boolean; detail: string }> {
  try {
    if (what === 'avatar') {
      const w = workersAi(AVATAR_MODEL);
      if (!w) return { ok: false, detail: 'Cloudflare is not set up on this server.' };
      const res = await doFetch(w.url, { method: 'POST', headers: w.headers, body: JSON.stringify({ prompt: 'a plain blue circle', steps: 1 }), signal: AbortSignal.timeout(60_000) });
      const data: any = await res.json().catch(() => null);
      if (!res.ok) return { ok: false, detail: modelRefusal(res.status, data) };
      return data?.result?.image ? { ok: true, detail: 'drew a test picture' } : { ok: false, detail: 'Cloudflare returned no picture.' };
    }
    if (what === 'browser') return { ok: true, detail: `opened “${(await browserRead(new URL('https://example.com/'))).title}”` };
    const t = backupTarget();
    if (!t) return { ok: false, detail: 'The backup model is off.' };
    const res = await doFetch(`${t.url}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${t.key}`, ...t.headers },
      body: JSON.stringify({ model: t.model, messages: [{ role: 'user', content: 'Reply with the word ready.' }], max_tokens: 300 }),
      signal: AbortSignal.timeout(60_000),
    });
    const data: any = await res.json().catch(() => null);
    if (!res.ok) return { ok: false, detail: modelRefusal(res.status, data) };
    const text = String(data?.choices?.[0]?.message?.content ?? '').trim();
    return text ? { ok: true, detail: `answered “${text.slice(0, 60)}”` } : { ok: false, detail: 'The model returned an empty answer.' };
  } catch (e) { return { ok: false, detail: e instanceof Error ? e.message : String(e) }; }
}
