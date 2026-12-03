/**
 * One case, one worker. The model may only cite URLs the search adapter returned (plus the property id
 * already on the case). Outreach and claim-filing instructions are stripped. Nothing is marked verified.
 */

import { createHash } from 'node:crypto';
import { stripForbiddenActions } from './safety.js';
import type { SearchHit } from './search.js';
import type { AddressClue, CaseRow, FindingPerson, Findings, SourceType } from './types.js';
import { SOURCE_TYPES } from './types.js';

export const WORKER_SYSTEM = `You research one lost-asset case from the public hits you are given. You propose who the current owner contact, heir, or estate representative might be.

Rules you cannot break:
- Every finding is UNVERIFIED. A person reviews it. You do not decide the case.
- Do not contact anyone. No email, SMS, phone call, or mail. Do not include an outreach plan.
- Do not file a claim, open a claim portal, or tell anyone to submit a claim.
- Do not use paid people-search. Do not invent a source URL. Cite only the hits listed in the prompt.
- If the hits are empty or do not support a conclusion, set ownerVital to "unknown" and people to [].
- Public contact clues (an address or phone printed in an obituary) may be copied into publicContactClue. They are notes, not a request to use them.

Reply with one JSON object and no other text:
{"ownerVital":"alive"|"deceased"|"unknown","confidence":0.0,"summary":"","people":[{"fullName":"","role":"heir"|"estate_representative"|"owner"|"other","relationshipClaimed":"","locationGeneralized":"","confidence":0.0,"sourceUrl":"","excerpt":"","sourceType":"obituary"|"probate_index"|"opencorporates"|"business_filing"|"public_web","publicContactClue":""}],"addressClues":[{"text":"","sourceUrl":"","excerpt":"","sourceType":"public_web","confidence":0.0}]}`;

export function queriesFor(row: CaseRow): string[] {
  const name = row.OWNER_NAME || row.OWNER_NAME_RAW;
  const place = [row.OWNER_CITY, row.OWNER_STATE].filter(Boolean).join(' ');
  const queries = [
    `"${name}" obituary ${place}`.trim(),
    `"${name}" probate ${row.OWNER_STATE}`.trim(),
  ];
  if (/\b(inc|llc|corp|bank|credit union|trust)\b/i.test(row.HOLDER_NAME)) {
    queries.push(`"${row.HOLDER_NAME}" opencorporates ${row.OWNER_STATE}`.trim());
  }
  return queries.slice(0, 3);
}

export function buildWorkerPrompt(row: CaseRow, hits: SearchHit[]): string {
  return [
    `Case ${row.ASSET_CASE_ID}`,
    `Owner: ${row.OWNER_NAME}`,
    `Owner raw: ${row.OWNER_NAME_RAW}`,
    `Place: ${[row.OWNER_CITY, row.OWNER_STATE, row.OWNER_ZIP].filter(Boolean).join(' ')}`,
    `Property type: ${row.PROPERTY_TYPE}`,
    `Holder: ${row.HOLDER_NAME}`,
    `Property id already on the case (do not fetch it): ${row.PROPERTY_ID || 'none'}`,
    'Do not change CASE_STATUS, HEIR_STATUS, or CONTACT_STATUS. Those stay as they are until a person reviews.',
    '',
    'Public hits (the only URLs you may cite):',
    hits.length ? JSON.stringify(hits.map((hit) => ({ title: hit.title, url: hit.url, snippet: hit.snippet, sourceType: hit.sourceType }))) : '[]',
  ].join('\n');
}

export function clamp01(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

function asSource(value: unknown): SourceType {
  const text = String(value ?? '');
  return (SOURCE_TYPES as readonly string[]).includes(text) ? text as SourceType : 'public_web';
}

export function extractJson(raw: string): unknown {
  const trimmed = raw.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  return JSON.parse(fence ? fence[1] : trimmed);
}

export function parseFindings(raw: string, allowedUrls: ReadonlySet<string>): Findings {
  const stripped: string[] = [];
  let parsed: unknown;
  try { parsed = extractJson(raw); } catch { throw new Error('Worker reply was not JSON.'); }
  const cleaned = stripForbiddenActions(parsed, stripped) as Record<string, unknown>;
  const vital = cleaned.ownerVital;
  const ownerVital = vital === 'alive' || vital === 'deceased' || vital === 'unknown' ? vital : 'unknown';
  const peopleIn = Array.isArray(cleaned.people) ? cleaned.people : [];
  const people: FindingPerson[] = [];
  for (const item of peopleIn) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const sourceUrl = String(row.sourceUrl ?? '').trim();
    if (sourceUrl && !allowedUrls.has(sourceUrl)) {
      stripped.push(`url:${sourceUrl}`);
      continue;
    }
    const fullName = String(row.fullName ?? '').trim();
    if (!fullName) continue;
    people.push({
      fullName,
      role: String(row.role ?? 'other').slice(0, 80),
      relationshipClaimed: String(row.relationshipClaimed ?? '').slice(0, 120),
      locationGeneralized: String(row.locationGeneralized ?? '').slice(0, 160),
      confidence: clamp01(row.confidence),
      sourceUrl,
      excerpt: String(row.excerpt ?? '').slice(0, 500),
      sourceType: sourceUrl ? asSource(row.sourceType) : 'public_web',
      publicContactClue: String(row.publicContactClue ?? '').slice(0, 200),
    });
  }
  const cluesIn = Array.isArray(cleaned.addressClues) ? cleaned.addressClues : [];
  const addressClues: AddressClue[] = [];
  for (const item of cluesIn) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const sourceUrl = String(row.sourceUrl ?? '').trim();
    if (sourceUrl && !allowedUrls.has(sourceUrl)) {
      stripped.push(`url:${sourceUrl}`);
      continue;
    }
    const text = String(row.text ?? '').trim();
    if (!text) continue;
    addressClues.push({
      text: text.slice(0, 200),
      sourceUrl,
      excerpt: String(row.excerpt ?? '').slice(0, 500),
      sourceType: asSource(row.sourceType),
      confidence: clamp01(row.confidence),
    });
  }
  return {
    ownerVital,
    confidence: clamp01(cleaned.confidence),
    summary: String(cleaned.summary ?? '').slice(0, 800),
    people,
    addressClues,
    stripped,
  };
}

export function normName(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function reliability(confidence: number): string {
  if (confidence >= 0.75) return 'high';
  if (confidence >= 0.4) return 'medium';
  return 'low';
}

export function excerptHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}
