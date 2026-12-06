import crypto from 'node:crypto';
import fs from 'node:fs';
import { db, now } from './db.js';
import { appendRow } from './store.js';
import { dispatchRoomMessage, onRoomPost, teamMembers } from './agent/rooms.js';
import { enqueue } from './agent/loop.js';

/**
 * Team chat in Zulip (self-hosted on its own box, at its own domain). Bot HQ keeps the roster; Zulip is where the
 * team talks. Each team is a Zulip channel, each Bot on it a Zulip bot account, each person with an email a Zulip
 * user. Messages flow both ways:
 *
 *   Zulip → Bot HQ: one long-poll on Zulip's event queue (as the service account, which is on every team channel).
 *     A person's message lands in the team's chat here and goes through dispatchRoomMessage, so the lead / @mention /
 *     observer rules are exactly the ones the Bot HQ team chat uses.
 *   Bot HQ → Zulip: whatever a Bot posts to a team (post_to_group → postToRoom) is posted in Zulip as that Bot's own
 *     Zulip account; a person typing in Bot HQ's team chat is posted by the service account with their name.
 *
 * People sign in to Zulip through Bot HQ: a JWT (HS256, shared key) for their email, posted to /accounts/login/jwt/.
 *
 *   ZULIP_URL                         https://chat.example.com (what browsers and this server both use)
 *   ZULIP_EMAIL / ZULIP_API_KEY[_FILE] the service account: an organization administrator that may create users
 *   ZULIP_JWT_KEY[_FILE]              the key in Zulip's JWT_AUTH_KEYS for the organization
 */

export interface ZulipConfig { url: string; email: string; apiKey: string; jwtKey: string }

const secret = (env: NodeJS.ProcessEnv, name: string) => {
  if (env[name]) return env[name]!.trim();
  const file = env[`${name}_FILE`];
  if (!file) return '';
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; }
};

export function zulipConfig(env: NodeJS.ProcessEnv = process.env): ZulipConfig | null {
  const url = (env.ZULIP_URL ?? '').trim().replace(/\/+$/, '');
  const email = (env.ZULIP_EMAIL ?? '').trim();
  const apiKey = secret(env, 'ZULIP_API_KEY');
  const jwtKey = secret(env, 'ZULIP_JWT_KEY');
  // The API key and sign-in tokens travel to this address: https only, plain http just for a local Zulip.
  const local = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(url);
  if (!(url.startsWith('https://') || local) || !email || !apiKey || !jwtKey) return null;
  return { url, email, apiKey, jwtKey };
}

export class ZulipError extends Error {
  constructor(message: string, readonly status = 502, readonly code?: string) { super(message); }
}

type Res = { ok: boolean; status: number; json(): Promise<any> };
export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<Res>;
let fetcher: Fetch = (url, init) => fetch(url, init) as unknown as Promise<Res>;
/** Tests swap in a fake Zulip. */
export function setZulipFetch(f: Fetch) { fetcher = f; }

interface Auth { email: string; key: string }

async function call(cfg: ZulipConfig, method: string, path: string, params?: Record<string, unknown>, auth?: Auth, timeoutMs = 20_000): Promise<any> {
  const a = auth ?? { email: cfg.email, key: cfg.apiKey };
  const form = params
    ? new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]))
    : undefined;
  const get = method === 'GET';
  const url = `${cfg.url}/api/v1${path}${get && form ? `?${form}` : ''}`;
  let res: Res;
  try {
    res = await fetcher(url, {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(`${a.email}:${a.key}`).toString('base64')}`,
        ...(!get && form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
      body: !get && form ? form.toString() : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new ZulipError('Team chat is not answering right now.');
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j?.result === 'error') throw new ZulipError(j?.msg || `Zulip ${method} ${path}: ${res.status}`, res.status, j?.code);
  return j;
}

// ---------- links between Bot HQ and Zulip ----------

type LinkKind = 'team' | 'bot' | 'person';
interface Link { kind: LinkKind; localId: string; zulipId: number; email: string | null; apiKey: string | null; name: string | null }

let tableReady = false;
export function initZulip() {
  if (tableReady) return;
  db.exec(`CREATE TABLE IF NOT EXISTS zulip_links (
    kind TEXT NOT NULL,           -- team (zulip_id = channel id) | bot (a Zulip bot account) | person (local_id = lowercased email)
    local_id TEXT NOT NULL,
    zulip_id INTEGER NOT NULL,
    email TEXT,
    api_key TEXT,                 -- bots only: their own Zulip key, used to post as them
    name TEXT,                    -- teams: channel name; bots: the full name last synced
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (kind, local_id)
  )`);
  tableReady = true;
}

function getLink(kind: LinkKind, localId: string): Link | null {
  initZulip();
  const r = db.prepare('SELECT * FROM zulip_links WHERE kind=? AND local_id=?').get(kind, localId) as any;
  return r ? { kind: r.kind, localId: r.local_id, zulipId: r.zulip_id, email: r.email, apiKey: r.api_key, name: r.name } : null;
}

function setLink(l: Link) {
  initZulip();
  db.prepare(`INSERT INTO zulip_links(kind, local_id, zulip_id, email, api_key, name, updated_at) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(kind, local_id) DO UPDATE SET zulip_id=excluded.zulip_id, email=excluded.email, api_key=excluded.api_key, name=excluded.name, updated_at=excluded.updated_at`)
    .run(l.kind, l.localId, l.zulipId, l.email, l.apiKey, l.name, now());
}

const teamByChannel = (channelId: number) =>
  (db.prepare("SELECT local_id FROM zulip_links WHERE kind='team' AND zulip_id=?").get(channelId) as any)?.local_id as string | undefined;

const linkedUserIds = () =>
  new Set((db.prepare("SELECT zulip_id FROM zulip_links WHERE kind IN ('bot','person')").all() as any[]).map((r) => r.zulip_id as number));

// ---------- pure helpers ----------

/** Zulip's short_name for a Bot's account (Zulip appends "-bot@<host>"): its name, plus a bit of its id to stay unique. */
export function botShortName(name: string, botId: string): string {
  const slug = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'bot';
  return `${slug}-${botId.replace(/[^a-z0-9]/gi, '').slice(-5).toLowerCase()}`;
}

/** Zulip writes mentions as @**Name** (or @**Name|12**, @_**Name** for silent); Bot HQ's dispatch looks for @Name. */
export function fromZulipText(content: string): string {
  return content.replace(/@_?\*\*([^*|]+?)(?:\|\d+)?\*\*/g, '@$1').trim();
}

/** A Zulip web link to one channel (the name part is cosmetic; Zulip reads the id). */
export function channelHash(channelId: number, name: string): string {
  return `#narrow/channel/${channelId}-${encodeURIComponent(name.replace(/\s+/g, '-')).replace(/%/g, '.')}`;
}

const b64url = (s: string | Buffer) => Buffer.from(s).toString('base64url');
/** An HS256 JWT. Zulip only needs `email`; `exp` keeps a leaked token useless after a minute. */
export function signJwt(payload: Record<string, unknown>, key: string): string {
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', key).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

/** Sync operations run one at a time, so two of them never create the same Bot twice. */
let chain: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const p = chain.then(fn, fn);
  chain = p.catch(() => undefined);
  return p;
}

let selfId: number | null = null;
async function serviceId(cfg: ZulipConfig): Promise<number> {
  if (selfId == null) selfId = (await call(cfg, 'GET', '/users/me')).user_id as number;
  return selfId;
}

// ---------- accounts ----------

async function ensureBot(cfg: ZulipConfig, bot: { id: string; name: string }): Promise<Link> {
  const have = getLink('bot', bot.id);
  if (have) {
    if (have.name !== bot.name) {
      await call(cfg, 'PATCH', `/bots/${have.zulipId}`, { full_name: bot.name }).catch(() => undefined);
      setLink({ ...have, name: bot.name });
    }
    return { ...have, name: bot.name };
  }
  const made = await call(cfg, 'POST', '/bots', { full_name: bot.name, short_name: botShortName(bot.name, bot.id) });
  const user = (await call(cfg, 'GET', `/users/${made.user_id}`)).user;
  const link: Link = { kind: 'bot', localId: bot.id, zulipId: made.user_id, email: user.email, apiKey: made.api_key, name: bot.name };
  setLink(link);
  return link;
}

/**
 * A Zulip user for this email, made if missing (with a random password nobody knows: they sign in through Bot HQ).
 * Null when that account was turned off in Zulip: it stays off, and is left out of channels.
 */
async function ensurePerson(cfg: ZulipConfig, email: string, name: string): Promise<number | null> {
  const key = email.trim().toLowerCase();
  const have = getLink('person', key);
  let id: number;
  try {
    const user = (await call(cfg, 'GET', `/users/${encodeURIComponent(have ? String(have.zulipId) : key)}`)).user;
    if (user.is_active === false) return null;
    id = user.user_id;
  } catch (e) {
    if (!(e instanceof ZulipError) || e.status !== 400) throw e;
    id = (await call(cfg, 'POST', '/users', { email: key, full_name: name || key.split('@')[0], password: crypto.randomBytes(24).toString('base64url') })).user_id;
  }
  setLink({ kind: 'person', localId: key, zulipId: id, email: key, apiKey: null, name });
  return id;
}

// ---------- teams ----------

/** The channel name for a team: its own name, unless another team already took that name in Zulip. */
function channelNameFor(team: { id: string; name: string }): string {
  const base = team.name.trim().slice(0, 50) || 'Team';
  const taken = db.prepare("SELECT 1 FROM zulip_links WHERE kind='team' AND lower(name)=lower(?) AND local_id<>?").get(base, team.id);
  return taken ? `${base} (${team.id.slice(-4)})` : base;
}

export interface TeamChannel { channelId: number; channelName: string }

async function syncTeamNow(cfg: ZulipConfig, teamId: string): Promise<TeamChannel> {
  const team = db.prepare("SELECT id, name, description FROM bots WHERE id=? AND kind='team'").get(teamId) as any;
  if (!team) throw new ZulipError('No such team.', 404);
  const members = teamMembers(teamId);
  const want: number[] = [await serviceId(cfg)];
  for (const m of members) {
    if (m.kind === 'bot') want.push((await ensureBot(cfg, m)).zulipId);
    else if (m.label?.includes('@')) {
      const id = await ensurePerson(cfg, m.label, m.name);
      if (id != null) want.push(id);
    }
  }

  const link = getLink('team', teamId);
  const wanted = channelNameFor(team);
  let name = link?.name ?? wanted;
  if (link && link.name !== wanted) {
    // The team was renamed in Bot HQ: rename its channel (keep the old name if Zulip refuses).
    try { await call(cfg, 'PATCH', `/streams/${link.zulipId}`, { new_name: wanted }); name = wanted; } catch { /* keep */ }
  }
  const join = (n: string) => call(cfg, 'POST', '/users/me/subscriptions', {
    subscriptions: [{ name: n, description: (team.description || `Bot HQ team ${team.name}`).slice(0, 1000) }],
    principals: [...new Set(want)],
  });
  // The id comes from the service account's own subscriptions: an archived channel still "joins" by name
  // (Zulip answers already_subscribed) but can't be used, so it counts as missing.
  const liveId = async (n: string): Promise<number | null> => {
    const subs = ((await call(cfg, 'GET', '/users/me/subscriptions')).subscriptions ?? []) as any[];
    const s = subs.find((x) => x.name === n);
    return s && !s.is_archived ? (s.stream_id as number) : null;
  };
  if (!link) {
    // A new team whose name a channel made in Zulip itself already holds gets a name of its own, so it never joins it.
    const exists = await call(cfg, 'GET', '/get_stream_id', { stream: name }).then(() => true, () => false);
    if (exists) name = `${name.slice(0, 50)} (${teamId.slice(-4)})`;
  }
  await join(name);
  // Looked up live every time: a linked channel archived since counts as missing, and the team moves to a new one.
  let channelId = await liveId(name);
  if (channelId == null) {
    // An archived channel holds the name: give the team's channel a name of its own.
    name = `${name.slice(0, 50)} (${teamId.slice(-4)})`;
    await join(name);
    channelId = await liveId(name);
  }
  if (channelId == null) throw new ZulipError(`The team chat channel "${name}" is archived or missing.`);
  setLink({ kind: 'team', localId: teamId, zulipId: channelId, email: null, apiKey: null, name });

  // Take off the channel only accounts Bot HQ made and that left the roster; people added in Zulip itself stay.
  const subs: number[] = (await call(cfg, 'GET', `/streams/${channelId}/members`)).subscribers ?? [];
  const ours = linkedUserIds();
  const drop = subs.filter((id) => ours.has(id) && !want.includes(id));
  if (drop.length) await call(cfg, 'DELETE', '/users/me/subscriptions', { subscriptions: [name], principals: drop });
  return { channelId, channelName: name };
}

export const syncTeam = (cfg: ZulipConfig, teamId: string) => serial(() => syncTeamNow(cfg, teamId));

const pending = new Map<string, NodeJS.Timeout>();
/** After a roster change: sync that team shortly, in the background. Does nothing when team chat isn't set up. */
export function scheduleTeamSync(teamId: string, cfg = zulipConfig()) {
  if (!cfg) return;
  clearTimeout(pending.get(teamId));
  pending.set(teamId, setTimeout(() => {
    pending.delete(teamId);
    syncTeam(cfg, teamId).catch((e) => console.warn(`[zulip] sync ${teamId}: ${(e as Error).message}`));
  }, 1500).unref());
}

/**
 * What the Team chat tab loads: makes sure the team's channel and the signed-in person's Zulip account exist and are
 * joined, then returns an auto-submitting form that signs them in to Zulip and opens that channel.
 */
export async function openTeamChat(cfg: ZulipConfig, teamId: string, person: { email: string; name: string }): Promise<string> {
  const ch = await syncTeam(cfg, teamId);
  const pid = await serial(() => ensurePerson(cfg, person.email, person.name));
  if (pid == null) throw new ZulipError('Your team chat account is turned off. Ask a team chat administrator to turn it back on.', 403);
  await call(cfg, 'POST', '/users/me/subscriptions', { subscriptions: [{ name: ch.channelName }], principals: [pid] });
  const token = signJwt({ email: person.email.trim().toLowerCase(), exp: Math.floor(Date.now() / 1000) + 60 }, cfg.jwtKey);
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  // The browser keeps the #fragment through Zulip's redirect after sign-in, so it lands on the team's channel.
  const action = `${cfg.url}/accounts/login/jwt/${channelHash(ch.channelId, ch.channelName)}`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Opening team chat…</title></head>
<body style="font:14px system-ui;color:#888;display:grid;place-items:center;height:100vh;margin:0">
<form id="f" method="post" action="${esc(action)}"><input type="hidden" name="token" value="${esc(token)}"><noscript><button>Open team chat</button></noscript></form>
Opening team chat…<script>document.getElementById('f').submit()</script></body></html>`;
}

// ---------- Bot HQ → Zulip ----------

const lastTopic = new Map<string, string>();
const topicFor = (teamId: string) => lastTopic.get(teamId) ?? 'team chat';

async function postToChannel(cfg: ZulipConfig, teamId: string, content: string, auth?: Auth) {
  const link = getLink('team', teamId);
  const ch = link ? { channelId: link.zulipId } : await syncTeam(cfg, teamId);
  await call(cfg, 'POST', '/messages', { type: 'stream', to: ch.channelId, topic: topicFor(teamId), content: content.slice(0, 9000) }, auth);
}

/** A Bot posted to a team: say it in Zulip as that Bot. */
export async function mirrorBotPost(cfg: ZulipConfig, teamId: string, bot: { id: string; name: string }, text: string) {
  const link = getLink('bot', bot.id) ?? (await syncTeam(cfg, teamId), getLink('bot', bot.id));
  if (!link?.apiKey || !link.email) return;
  await postToChannel(cfg, teamId, text, { email: link.email, key: link.apiKey });
}

/** Someone typed in Bot HQ's team chat: post it in Zulip, with their name, as the service account. */
export async function mirrorUserPost(cfg: ZulipConfig, teamId: string, author: string, text: string) {
  await postToChannel(cfg, teamId, `**${author}:** ${text}`);
}

/** Fire-and-forget wrappers the routes call; they never throw and do nothing when team chat isn't set up. */
export function mirrorUserPostSoon(teamId: string, author: string, text: string, cfg = zulipConfig()) {
  if (cfg) mirrorUserPost(cfg, teamId, author, text).catch((e) => console.warn(`[zulip] mirror: ${(e as Error).message}`));
}

// ---------- Zulip → Bot HQ ----------

export interface ZulipMessage { id: number; type: string; stream_id?: number; subject?: string; content: string; sender_id: number; sender_email: string; sender_full_name: string }
type Dispatch = (teamId: string, text: string) => void;
const defaultDispatch: Dispatch = (teamId, text) => dispatchRoomMessage(teamId, text, enqueue);

/** One message from Zulip's event queue. Returns the team it went to, or null when it was ignored. */
export function handleZulipMessage(cfg: ZulipConfig, m: ZulipMessage, dispatch: Dispatch = defaultDispatch): string | null {
  initZulip();
  if (m.type !== 'stream' || m.stream_id == null) return null;
  const teamId = teamByChannel(m.stream_id);
  if (!teamId) return null;
  // Our own posts (the service account, any Bot's account) come back through the queue too. Zulip usually hides
  // people's real addresses (sender_email is then a stand-in like user10@host), so the service account is matched by id.
  if (m.sender_id === selfId || m.sender_email.toLowerCase() === cfg.email.toLowerCase() || /-bot@/i.test(m.sender_email)) return null;
  if (db.prepare("SELECT 1 FROM zulip_links WHERE kind='bot' AND zulip_id=?").get(m.sender_id)) return null;
  const text = fromZulipText(m.content);
  if (!text) return null;
  if (m.subject) lastTopic.set(teamId, m.subject);
  appendRow(teamId, 'message', { type: 'message', role: 'user', text, author: m.sender_full_name });
  db.prepare('UPDATE bots SET unread = unread + 1 WHERE id=?').run(teamId);
  const who = /^user\d+@/i.test(m.sender_email) ? m.sender_full_name : `${m.sender_full_name} <${m.sender_email}>`;
  dispatch(teamId, `[From ${who}, in this team's Zulip channel]\n${text}`);
  return teamId;
}

let running = false;
/** Starts the bridge: Bots' team posts go to Zulip, and Zulip's team messages come here. No-op without config. */
export function startZulipBridge(cfg = zulipConfig(), { listen = true } = {}) {
  if (!cfg || running) return;
  running = true;
  initZulip();
  onRoomPost((teamId, from, text) => {
    mirrorBotPost(cfg, teamId, from, text).catch((e) => console.warn(`[zulip] bot post: ${(e as Error).message}`));
  });
  if (!listen) return;
  void (async () => {
    let queue: string | null = null;
    let last = -1;
    let wait = 1000;
    for (;;) {
      try {
        if (!queue) {
          await serviceId(cfg); // known before any event, so the service account's own posts are recognised
          const r = await call(cfg, 'POST', '/register', { event_types: ['message'], apply_markdown: false });
          queue = r.queue_id; last = r.last_event_id;
        }
        const r = await call(cfg, 'GET', '/events', { queue_id: queue, last_event_id: last }, undefined, 120_000);
        for (const ev of r.events ?? []) {
          last = Math.max(last, ev.id);
          if (ev.type === 'message') {
            try { handleZulipMessage(cfg, ev.message); } catch (e) { console.warn(`[zulip] message ${ev.message?.id}: ${(e as Error).message}`); }
          }
        }
        wait = 1000;
      } catch (e) {
        if (e instanceof ZulipError && e.code === 'BAD_EVENT_QUEUE_ID') { queue = null; continue; }
        console.warn(`[zulip] events: ${(e as Error).message}; retrying in ${Math.round(wait / 1000)}s`);
        await new Promise((r) => setTimeout(r, wait).unref());
        wait = Math.min(wait * 2, 60_000);
      }
    }
  })();
  console.log(`[zulip] team chat bridge on ${cfg.url}`);
}
