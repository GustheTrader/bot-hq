import fs from 'node:fs';
import { ownsComputer } from './computer-owner.js';

/**
 * RaceWise race data for the bots: the TwinSpires card (entries, scratches, morning lines and Brisnet numbers) that
 * RaceWise's backup `card` agent saves every two hours in the Supabase on this Zo (GustheTrader/racewiseai.com,
 * scripts/backup-agents.ts and OTB_COLLECTION.md).
 *
 * Reading only. The tables are ts_schedule, ts_races and ts_runners, which have a public-read policy, so the anon key
 * is enough: Bot HQ never holds the RaceWise service key and cannot change anything there.
 *
 *   RACEWISE_DB_URL          the local Supabase gateway, default http://127.0.0.1:8000 (same computer)
 *   RACEWISE_ANON_KEY[_FILE] its anon or sb_publishable_… key (/opt/supabase/project/.env). Unset: the tools are not offered.
 *
 * Only the computer owner's bots see the tools: other accounts on this Bot HQ have no business with the owner's data.
 */

const TIMEOUT_MS = 15_000;
const MAX_RACES = 20;

export const racewiseUrl = () => (process.env.RACEWISE_DB_URL || 'http://127.0.0.1:8000').replace(/\/+$/, '');

function anonKey(): string {
  const direct = process.env.RACEWISE_ANON_KEY?.trim();
  if (direct) return direct;
  const file = process.env.RACEWISE_ANON_KEY_FILE;
  if (!file) return '';
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; }
}

export const racewiseEnabled = () => !!anonKey();

/** Only the owner of this computer: the RaceWise data is theirs. */
export const racewiseAllowed = (userId: string) => racewiseEnabled() && ownsComputer(userId);

export class RacewiseError extends Error {}

/**
 * The tracks RaceWise's TwinSpires card agent follows (TS_TRACKS in racewiseai.com scripts/backup-agents.ts), with the
 * names people use for them. Keep in step with that list: a track missing there has no card here either.
 */
export const TRACKS: { key: string; bris: string; names: string[]; unverified?: true }[] = [
  { key: 'belmont-park', bris: 'bel', names: ['belmont', 'belmont park', 'bed'] },
  { key: 'churchill-downs', bris: 'cd', names: ['churchill', 'churchill downs'] },
  { key: 'del-mar', bris: 'dmr', names: ['del mar'] },
  { key: 'gulfstream', bris: 'gp', names: ['gulfstream', 'gulfstream park', 'gpm'] },
  { key: 'monmouth-park', bris: 'mth', names: ['monmouth', 'monmouth park'] },
  { key: 'santa-anita', bris: 'sa', names: ['santa anita', 'santa anita park', 'sad'] },
  { key: 'saratoga', bris: 'sar', names: ['saratoga'] },
  { key: 'woodbine', bris: 'wo', names: ['woodbine', 'wot'] },
  { key: 'charles-town', bris: 'ct', names: ['charles town', 'twn'] },
  { key: 'horseshoe-indianapolis', bris: 'ind', names: ['horseshoe indianapolis', 'indiana grand', 'indianapolis', 'ijn'] },
  { key: 'keeneland', bris: 'kee', names: ['keeneland'] },
  { key: 'laurel-park', bris: 'lrl', names: ['laurel', 'laurel park'] },
  { key: 'delaware-park', bris: 'del', names: ['delaware', 'delaware park'], unverified: true },
  { key: 'parx', bris: 'prx', names: ['parx', 'parx racing'], unverified: true },
  { key: 'tampa-bay-downs', bris: 'tam', names: ['tampa', 'tampa bay', 'tampa bay downs', 'tb'] },
  { key: 'delta-downs', bris: 'ded', names: ['delta', 'delta downs', 'dtn'], unverified: true },
];

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** A track from a code (SA, sa), a key (santa-anita) or a name (Santa Anita); null when RaceWise does not follow it. */
export function findTrack(input: unknown): (typeof TRACKS)[number] | null {
  const q = squash(String(input ?? ''));
  if (!q) return null;
  return TRACKS.find((t) => t.bris === q || squash(t.key) === q || t.names.includes(q)) ?? null;
}

/** Race numbers from a list or from text as people write them: "3, 5-7", "R4 R8", [2, 9]. */
export function parseRaces(input: unknown): number[] {
  const parts = Array.isArray(input) ? input.map(String) : String(input ?? '').split(/[,;\s]+/);
  const out = new Set<number>();
  for (const raw of parts) {
    const p = raw.trim().replace(/^(race|r)\s*/i, '');
    if (!p) continue;
    const range = /^(\d{1,2})\s*[-–]\s*(\d{1,2})$/.exec(p);
    if (range) {
      const [a, b] = [Number(range[1]), Number(range[2])].sort((x, y) => x - y);
      for (let n = a; n <= b; n++) out.add(n);
    } else if (/^\d{1,2}$/.test(p)) out.add(Number(p));
    else throw new RacewiseError(`"${raw}" is not a race number.`);
  }
  const races = [...out].filter((n) => n >= 1 && n <= 30).sort((x, y) => x - y);
  if (races.length > MAX_RACES) throw new RacewiseError(`Ask for ${MAX_RACES} races or fewer at a time.`);
  return races;
}

/** Today in the owner's zone (RaceWise reports in Pacific time), as YYYY-MM-DD. */
export const today = (now = new Date(), zone = process.env.RACEWISE_TZ || 'America/Los_Angeles') =>
  new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

export function parseDate(input: unknown, now = new Date()): string {
  const s = String(input ?? '').trim().toLowerCase();
  if (!s || s === 'today') return today(now);
  if (s === 'tomorrow') return today(new Date(now.getTime() + 86_400_000));
  if (s === 'yesterday') return today(new Date(now.getTime() - 86_400_000));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) throw new RacewiseError('Give the date as YYYY-MM-DD, today, tomorrow or yesterday.');
  return s;
}

type Fetch = typeof fetch;

/** One PostgREST read. `query` is built here from checked values only. */
async function rest(table: string, query: string, f: Fetch = fetch): Promise<any[]> {
  const key = anonKey();
  if (!key) throw new RacewiseError('RaceWise is not connected on this server.');
  let r: Response;
  try {
    r = await f(`${racewiseUrl()}/rest/v1/${table}?${query}`, {
      headers: { apikey: key, authorization: `Bearer ${key}`, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new RacewiseError('RaceWise\'s database did not answer.');
  }
  if (!r.ok) throw new RacewiseError(`RaceWise's database answered ${r.status}.`);
  const body = await r.json().catch(() => null);
  if (!Array.isArray(body)) throw new RacewiseError('RaceWise\'s database sent something unexpected.');
  return body;
}

const RACE_COLS = 'race_number,post_time,status,distance,surface,race_type,purse,max_claim_price,conditions,entries_at,updated_at';
const RUNNER_COLS = [
  'race_number', 'program_number', 'post_position', 'name', 'scratched', 'jockey', 'trainer', 'weight', 'medication', 'equipment',
  'morning_line', 'profitline_odds', 'prime_power', 'pace_e1', 'pace_e2', 'pace_late', 'average_speed', 'average_speed_last3',
  'best_speed_at_distance', 'average_class', 'last_class', 'run_style', 'speed_points', 'days_off', 'expert_pick_rank',
  'comments_positive', 'comments_negative',
].join(',');

/** "Race 7 is" or "Races 5, 7 are". */
const racesAre = (ns: number[], rest: [string, string]) => `Race${ns.length > 1 ? 's' : ''} ${ns.join(', ')} ${ns.length > 1 ? rest[1] : rest[0]}`;

const title = (s: string) => s.replace(/\b\w/g, (c) => c.toUpperCase());
const trackList = () => TRACKS.map((t) => `${t.bris.toUpperCase()} ${title(t.names[0])}`).join(', ');

/** What the bot gets back for race_card: the races asked for, each with its runners, plus what is missing. */
export async function raceCard(userId: string, a: { track?: unknown; date?: unknown; races?: unknown }, f: Fetch = fetch, now = new Date()) {
  if (!racewiseAllowed(userId)) throw new RacewiseError('RaceWise data is only for the bots of this computer\'s owner, and only when it is connected.');
  const track = findTrack(a.track);
  if (!track) throw new RacewiseError(`RaceWise does not follow "${String(a.track ?? '')}" on TwinSpires. It follows: ${trackList()}.`);
  const date = parseDate(a.date, now);
  const races = parseRaces(a.races);
  const filter = `race_date=eq.${date}&track_key=eq.${track.key}${races.length ? `&race_number=in.(${races.join(',')})` : ''}`;
  const [rows, runners] = await Promise.all([
    rest('ts_races', `select=${RACE_COLS}&${filter}&order=race_number`, f),
    rest('ts_runners', `select=${RUNNER_COLS}&${filter}&order=race_number,post_position`, f),
  ]);
  const found = new Set(rows.map((r) => Number(r.race_number)));
  const missing = races.filter((n) => !found.has(n));
  const notes: string[] = [];
  if (!rows.length) notes.push(`No TwinSpires card is saved for ${title(track.names[0])} on ${date}: the track may be dark, the card agent may not have reached it yet (it runs every 2 hours), or TwinSpires did not list it.`);
  else if (missing.length) notes.push(`${racesAre(missing, ['is', 'are'])} not on the saved card.`);
  if (track.unverified) notes.push(`RaceWise guessed this track's TwinSpires code (${track.bris}) because it was dark when added, so its card may be missing until that is checked.`);
  const noRunners = rows.filter((r) => !runners.some((x) => x.race_number === r.race_number)).map((r) => r.race_number);
  if (noRunners.length) notes.push(`${racesAre(noRunners, ['has', 'have'])} no entries read yet (entries are read once a day per race).`);
  return {
    track: title(track.names[0]), track_code: track.bris.toUpperCase(), date,
    source: 'TwinSpires card with Brisnet numbers, saved by RaceWise on Zo. Scratches come from TwinSpires, which leaves scratched horses out; live odds and results come from OTB, not from here.',
    races: rows.map((r) => ({ ...r, runners: runners.filter((x) => x.race_number === r.race_number).map(({ race_number: _n, ...x }) => x) })),
    notes,
  };
}

/** What is racing on a day among the followed tracks (ts_schedule). */
export async function raceSchedule(userId: string, a: { date?: unknown }, f: Fetch = fetch, now = new Date()) {
  if (!racewiseAllowed(userId)) throw new RacewiseError('RaceWise data is only for the bots of this computer\'s owner, and only when it is connected.');
  const date = parseDate(a.date, now);
  const rows = await rest('ts_schedule', `select=track_key,bris_code,track_name,racing,races,first_post,last_post&race_date=eq.${date}&order=first_post.nullslast`, f);
  return {
    date,
    racing: rows.filter((r) => r.racing),
    dark: rows.filter((r) => !r.racing).map((r) => r.track_name),
    notes: rows.length ? [] : [`No schedule is saved for ${date} yet. The card agent writes it every 2 hours, for today's cards.`],
  };
}
