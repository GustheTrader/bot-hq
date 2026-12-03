/**
 * Hard limits for heir research. The swarm prepares UNVERIFIED notes for a person.
 * It does not contact anyone, file a claim, buy data, or publish case data.
 */

import path from 'node:path';

export class SafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafetyError';
  }
}

export class HeirSwarmError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = 'HeirSwarmError';
  }
}

/** Paid people-search products and claim portals. Official property ids already on a case are not URLs and are kept. */
const BLOCKED_HOSTS = [
  'ucpi.sco.ca.gov',
  'claimit.ca.gov',
  'missingmoney.com',
  'beenverified.com',
  'intelius.com',
  'spokeo.com',
  'truthfinder.com',
  'peoplefinders.com',
  'instantcheckmate.com',
  'radaris.com',
  'mylife.com',
  'pipl.com',
  'whitepages.com',
  'peoplelooker.com',
  'ussearch.com',
  'zabasearch.com',
];

const FORBIDDEN_OUTPUT_ROOTS = [
  '/var/lib/lostassets',
  '/home/lostassets',
  '/home/quanta',
  '/home/workspace/Archive',
  '/home/workspace/Projects/bot-hq',
  '/home/cloudroom-agent',
];

function hostOf(url: string): string | null {
  try { return new URL(url).hostname.toLowerCase(); } catch { return null; }
}

function hostBlocked(host: string): string | null {
  for (const blocked of BLOCKED_HOSTS) {
    if (host === blocked || host.endsWith(`.${blocked}`)) return blocked;
  }
  return null;
}

/** True when a URL must not be fetched or stored as a source. */
export function urlBlockReason(raw: string): string | null {
  const url = raw.trim();
  if (!url) return 'empty url';
  if (/^(mailto:|tel:|sms:)/i.test(url)) return 'outreach link';
  let parsed: URL;
  try { parsed = new URL(url); } catch { return 'not a url'; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'unsupported protocol';
  const blocked = hostBlocked(parsed.hostname.toLowerCase());
  if (blocked) {
    if (blocked === 'ucpi.sco.ca.gov') return 'no bulk scrape or captcha on ucpi.sco.ca.gov';
    if (blocked === 'claimit.ca.gov' || blocked === 'missingmoney.com') return 'claim portal';
    return 'paid people-search';
  }
  if (/\/(captcha|login|signin|sign-in)(\/|$)/i.test(parsed.pathname)) return 'login or captcha';
  return null;
}

export function isBlockedUrl(url: string): boolean {
  return urlBlockReason(url) !== null;
}

function isUnder(target: string, root: string): boolean {
  const t = path.resolve(target);
  const r = path.resolve(root);
  return t === r || t.startsWith(r + path.sep);
}

/**
 * Proposed updates go to a new file under this workspace (or a test temp dir).
 * Live databases, the archive, and Cloudroom config are refused.
 */
export function assertOutputPathAllowed(file: string): void {
  if (!file || !file.trim()) throw new SafetyError('Output path is empty.');
  const resolved = path.resolve(file);
  if (/abandonfunds\.org/i.test(resolved)) {
    throw new SafetyError('PII stays in the private store. Refusing to publish case data to a public landing site.');
  }
  for (const root of FORBIDDEN_OUTPUT_ROOTS) {
    if (isUnder(resolved, root)) throw new SafetyError(`Refusing to write heir data under ${root}.`);
  }
}

/** There is no public export. Calling this is a bug in the caller. */
export function publishToLandingSite(_rows: unknown): never {
  throw new SafetyError('PII stays in the private store. Refusing to publish case or heir data to the public landing site.');
}

export function attemptOutreach(): never {
  throw new SafetyError('Heir swarm does not contact anyone: no email, SMS, calls, or mail.');
}

export function attemptClaimFiling(): never {
  throw new SafetyError('Heir swarm does not file claims or open claim portals.');
}

const OUTREACH_ACTION = /\b(send|email|e-mail|sms|text message|phone call|call them|mail them|file a claim|submit a claim|open the claim portal)\b/i;

/** Drop model fields that tell a person (or a bot) to make contact or file a claim. */
export function stripForbiddenActions(value: unknown, stripped: string[]): unknown {
  if (Array.isArray(value)) return value.map((item) => stripForbiddenActions(item, stripped));
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (/^(outreach|actions?|recommendedaction|nextcontact|fileclaim|claimfiling)$/i.test(key)) {
      stripped.push(key);
      continue;
    }
    if (typeof item === 'string' && /^(action|recommendation|nextstep)$/i.test(key) && OUTREACH_ACTION.test(item)) {
      stripped.push(key);
      continue;
    }
    out[key] = stripForbiddenActions(item, stripped);
  }
  return out;
}
