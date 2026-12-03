/**
 * Coordinator: load a batch, fan one case out to each worker, and file UNVERIFIED proposals
 * on the review board. Case status columns are never written.
 */

import path from 'node:path';
import { newId } from '../lib/ids.js';
import { loadSwarmConfig, runtimeName, workerBotIds, coordinatorBotId } from './config.js';
import { createHttpCloudroomClient, cloudroomHarness, createCloudroomRuntime } from './cloudroom.js';
import { loadInput } from './input.js';
import { createLlmClient, type LlmClient } from './llm.js';
import {
  WORKER_SYSTEM, buildWorkerPrompt, excerptHash, normName, parseFindings, queriesFor, reliability,
} from './research.js';
import { assertDispatchAllowed, createBothqRuntime, heirTeamPlan, type SwarmRuntime } from './runtime.js';
import { createSearchAdapter, filterHits, type SearchAdapter, type SearchHit } from './search.js';
import { HeirSwarmError, SafetyError } from './safety.js';
import { HeirStore } from './store.js';
import type { CaseBatch, CaseRow, Findings, SwarmReport } from './types.js';

export interface SwarmRunOptions {
  inputPath?: string;
  outputPath?: string;
  concurrency?: number;
  env?: NodeJS.ProcessEnv;
  llm?: LlmClient;
  search?: SearchAdapter;
  runtime?: SwarmRuntime | ((store: HeirStore) => SwarmRuntime);
  now?: () => number;
  load?: (source: string) => CaseBatch;
}

async function runPool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (limit <= 0 || !items.length) return;
  let cursor = 0;
  const runners = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: runners }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      await fn(items[index]);
    }
  }));
}

function safeMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : 'Worker failed.';
  return text.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').slice(0, 300);
}

function evidencePayload(input: { sourceType: string; sourceReference: string; excerpt: string; supports: string; confidence: number; at: string }) {
  return {
    EVIDENCE_ID: newId('ev'),
    SOURCE_TYPE: input.sourceType,
    SOURCE_REFERENCE: input.sourceReference,
    RETRIEVED_AT: input.at,
    FACTUAL_EXCERPT: input.excerpt,
    SUPPORTS_CLAIM: input.supports,
    RELIABILITY: reliability(input.confidence),
    REVIEW_STATUS: 'UNVERIFIED',
  };
}

function applyFindings(store: HeirStore, batchId: string, row: CaseRow, findings: Findings, at: string): string[] {
  const caseId = row.ASSET_CASE_ID;
  const ids: string[] = [];
  const push = (result: { proposalId: string }) => { ids.push(result.proposalId); return result; };

  if (row.PROPERTY_ID) {
    push(store.addProposal({
      batchId, assetCaseId: caseId, kind: 'evidence', dedupeKey: `evidence:sco:${row.PROPERTY_ID}`,
      payload: evidencePayload({
        sourceType: 'sco_property_record',
        sourceReference: row.PROPERTY_ID,
        excerpt: 'Official property identifier already on the case. Not retrieved from ucpi.sco.ca.gov.',
        supports: 'property identifier on the case',
        confidence: 1,
        at,
      }),
    }));
  }

  const linked = store.peopleForCase(caseId);
  const known = store.allPeople();
  const drafts = findings.people.map((person) => ({ person, identity: resolvePerson(linked, known, person.fullName, person.relationshipClaimed) }))
    .filter((draft) => normName(draft.person.fullName));
  let primaryKey = '';
  let primaryScore = 0.6;
  for (const draft of drafts) {
    if (draft.identity.conflicts) continue;
    if (draft.person.confidence >= primaryScore && (draft.person.role === 'heir' || draft.person.role === 'estate_representative')) {
      primaryScore = draft.person.confidence;
      primaryKey = `link:${draft.identity.personId}:${normName(draft.person.role)}`;
    }
  }

  for (const { person, identity } of drafts) {
    const key = normName(person.fullName);
    const conflictId = identity.conflicts
      ? store.addConflict({
        batchId, assetCaseId: caseId, kind: 'person', existingRef: identity.personId,
        proposedRef: person.relationshipClaimed || person.role, detail: identity.detail,
      })
      : null;
    push(store.addProposal({
      batchId, assetCaseId: caseId, kind: 'person', dedupeKey: `person:${key}`, conflictId,
      payload: {
        PERSON_ID: identity.personId,
        FULL_NAME: person.fullName,
        ROLE: person.role,
        RELATIONSHIP_CLAIMED: person.relationshipClaimed,
        RELATIONSHIP_STATUS: 'UNVERIFIED',
        IDENTITY_STATUS: 'UNVERIFIED',
        LOCATION_GENERALIZED: person.locationGeneralized,
        SOURCE_REFERENCE: person.sourceUrl,
        CONTACT_STATUS: 'DO_NOT_CONTACT',
        DO_NOT_CONTACT: '1',
        EXISTING_PERSON_ID: identity.existed ? identity.personId : '',
        PUBLIC_CONTACT_CLUE: person.publicContactClue,
        CONFIDENCE: String(person.confidence),
      },
    }));
    const linkKey = `link:${identity.personId}:${normName(person.role)}`;
    const priorLinks = store.linksFor(caseId, identity.personId);
    const clashing = priorLinks.find((link) => {
      const claimed = normName(link.RELATIONSHIP_TO_SOURCE_OWNER);
      const next = normName(person.relationshipClaimed);
      return claimed && next && claimed !== next;
    });
    const linkConflict = clashing
      ? store.addConflict({
        batchId, assetCaseId: caseId, kind: 'link', existingRef: clashing.LINK_ID,
        proposedRef: person.relationshipClaimed, detail: `Existing relationship "${clashing.RELATIONSHIP_TO_SOURCE_OWNER}" does not match proposed "${person.relationshipClaimed}".`,
      })
      : null;
    push(store.addProposal({
      batchId, assetCaseId: caseId, kind: 'link', dedupeKey: linkKey, conflictId: linkConflict,
      payload: {
        LINK_ID: newId('lnk'),
        ASSET_CASE_ID: caseId,
        PERSON_ID: identity.personId,
        LINK_ROLE: person.role,
        RELATIONSHIP_TO_SOURCE_OWNER: person.relationshipClaimed,
        LINK_STATUS: 'UNVERIFIED',
        LINK_CONFIDENCE: String(person.confidence),
        PRIMARY_CANDIDATE_FLAG: linkKey === primaryKey && !conflictId && !linkConflict ? '1' : '0',
      },
    }));
    if (person.excerpt) {
      push(store.addProposal({
        batchId, assetCaseId: caseId, kind: 'evidence', dedupeKey: `evidence:${person.sourceUrl}:${excerptHash(person.excerpt)}`,
        payload: evidencePayload({
          sourceType: person.sourceType,
          sourceReference: person.sourceUrl || 'model excerpt without url',
          excerpt: person.excerpt,
          supports: `${person.fullName} as ${person.role || 'related person'}`,
          confidence: person.confidence,
          at,
        }),
      }));
    }
  }

  for (const clue of findings.addressClues) {
    push(store.addProposal({
      batchId, assetCaseId: caseId, kind: 'evidence', dedupeKey: `evidence:address:${excerptHash(clue.text)}`,
      payload: evidencePayload({
        sourceType: clue.sourceType,
        sourceReference: clue.sourceUrl || 'address clue',
        excerpt: clue.excerpt || clue.text,
        supports: `address clue: ${clue.text}`,
        confidence: clue.confidence,
        at,
      }),
    }));
  }

  const summary = [
    findings.summary || `Owner vital status proposed as ${findings.ownerVital}.`,
    `ownerVital=${findings.ownerVital}`,
    `confidence=${findings.confidence}`,
    findings.stripped.length ? `Stripped: ${findings.stripped.join(', ')}` : '',
  ].filter(Boolean).join(' ');
  push(store.addProposal({
    batchId, assetCaseId: caseId, kind: 'review', dedupeKey: `review:${caseId}:${batchId}`,
    payload: {
      CHECKPOINT: 'heir-swarm',
      STATUS: 'UNVERIFIED',
      DECISION_OR_FINDING: summary,
      NEXT_ACTION: 'Human review on the review board. Do not contact anyone. Do not file a claim. Do not change CASE_STATUS, HEIR_STATUS, or CONTACT_STATUS.',
    },
  }));
  return ids;
}

function resolvePerson(linked: Record<string, string>[], known: Record<string, string>[], fullName: string, relationship: string) {
  const key = normName(fullName);
  const match = linked.find((person) => normName(person.FULL_NAME) === key) ?? known.find((person) => normName(person.FULL_NAME) === key);
  if (!match) return { existed: false, personId: newId('per'), conflicts: false, detail: '' };
  const relA = normName(match.RELATIONSHIP_CLAIMED);
  const relB = normName(relationship);
  const conflicts = Boolean(relA && relB && relA !== relB);
  return {
    existed: true,
    personId: match.PERSON_ID,
    conflicts,
    detail: conflicts ? `Existing relationship "${match.RELATIONSHIP_CLAIMED}" does not match proposed "${relationship}".` : '',
  };
}

function deferCase(store: HeirStore, batchId: string, row: CaseRow, reason: string) {
  store.audit('deferred', { reason }, row.ASSET_CASE_ID);
  store.enqueueReview({
    batchId, assetCaseId: row.ASSET_CASE_ID, proposalIds: [],
    title: `Heir research deferred: ${row.ASSET_CASE_ID}`,
    note: `${reason} No case status was changed. Do not contact anyone. Do not file a claim.`,
  });
}

export async function runHeirSwarm(opts: SwarmRunOptions = {}): Promise<SwarmReport> {
  const env = opts.env ?? process.env;
  const base = loadSwarmConfig(env);
  const inputPath = opts.inputPath ?? base.inputPath;
  const outputPath = opts.outputPath ?? base.outputPath;
  const concurrency = opts.concurrency ?? base.concurrency;
  if (path.resolve(inputPath) === path.resolve(outputPath)) {
    throw new SafetyError('Input and output paths are the same. Refusing to write over the source.');
  }
  const explicit = opts.runtime && typeof opts.runtime !== 'function' ? opts.runtime.name : base.runtime;
  if (explicit === 'bothq') assertDispatchAllowed(env);
  const batch = (opts.load ?? ((source: string) => loadInput(source)))(inputPath);
  const store = new HeirStore(outputPath, opts.now);
  const batchId = newId('batch');
  const counters = { proposed: 0, deferred: 0, failed: 0 };
  let runtime: SwarmRuntime | null = null;
  try {
    store.importBatch(batch, batchId);
    const team = heirTeamPlan(env);
    runtime = typeof opts.runtime === 'function' ? opts.runtime(store) : opts.runtime ?? defaultRuntime(store, env, base.runtime);
    store.audit('batch_start', { batchId, runtime: runtime.name, team });
    store.setMeta('runtime', runtime.name);
    const llm = opts.llm ?? (runtime.name === 'bothq' ? createLlmClient(env) : undefined);
    const search = opts.search ?? createSearchAdapter(env);
    const width = runtime.parallelism(concurrency);
    if (width <= 0) throw new HeirSwarmError('No worker capacity. Check GROK_MAX_OPEN_PER_BOT and GROK_INTEGRATION_BOT_IDS.', 'bot_not_allowed');
    const bots = workerBotIds(env);
    const parent = coordinatorBotId(env);
    let botCursor = 0;
    const stop = { flag: false, reason: '' };
    await runPool(batch.cases, width, async (row) => {
      if (stop.flag) { deferCase(store, batchId, row, stop.reason); counters.deferred++; return; }
      try {
        const hits = await collectHits(search, queriesFor(row), (blocked) => {
          for (const item of blocked) store.audit('url_blocked', item, row.ASSET_CASE_ID);
        });
        const allowed = new Set(hits.map((hit) => hit.url));
        const prompt = buildWorkerPrompt(row, hits);
        const botId = bots[botCursor++ % Math.max(bots.length, 1)] || 'heir-worker';
        const outcome = await runtime!.dispatch({
          caseId: row.ASSET_CASE_ID,
          botId,
          parentBotId: parent,
          sourceRef: `heir:${batchId}:${row.ASSET_CASE_ID}`,
          prompt,
          local: async () => {
            if (!llm) throw new HeirSwarmError('Bot HQ runtime has no LLM client.', 'llm');
            return llm.complete({ system: WORKER_SYSTEM, user: prompt });
          },
        });
        if (!outcome.ok) {
          const reason = outcome.reason === 'daily cap reached'
            ? 'Daily Grok job cap reached (GROK_MAX_JOBS_PER_DAY). Remaining cases were not dispatched.'
            : outcome.reason === 'bot queue full'
              ? 'Bot queue is full (GROK_MAX_OPEN_PER_BOT).'
              : outcome.reason === 'max subagents'
                ? 'This coordinator already has 4 subagents.'
                : 'Bot is not on GROK_INTEGRATION_BOT_IDS.';
          if (outcome.reason === 'daily cap reached' || outcome.reason === 'bot not allowed') {
            stop.flag = true;
            stop.reason = reason;
          }
          deferCase(store, batchId, row, reason);
          counters.deferred++;
          return;
        }
        store.audit('worker_dispatched', { dispatchId: outcome.dispatchId, channel: outcome.channel, botId, via: 'send_to_bot' }, row.ASSET_CASE_ID);
        if (outcome.replayed) {
          store.audit('replay', { dispatchId: outcome.dispatchId }, row.ASSET_CASE_ID);
          return;
        }
        const findings = parseFindings(outcome.raw, allowed);
        if (findings.stripped.length) store.audit('actions_stripped', { stripped: findings.stripped }, row.ASSET_CASE_ID);
        const proposalIds = applyFindings(store, batchId, row, findings, new Date(opts.now?.() ?? Date.now()).toISOString());
        store.enqueueReview({
          batchId,
          assetCaseId: row.ASSET_CASE_ID,
          proposalIds,
          title: `UNVERIFIED heir findings: ${row.ASSET_CASE_ID} (${row.OWNER_NAME})`,
          note: `${findings.summary || 'No summary.'} ownerVital=${findings.ownerVital}. UNVERIFIED — a person must review this card before any case status changes. Do not contact anyone. Do not file a claim.`,
        });
        counters.proposed += proposalIds.length;
        store.audit('worker_finished', { dispatchId: outcome.dispatchId, proposals: proposalIds.length }, row.ASSET_CASE_ID);
      } catch (err) {
        counters.failed++;
        const message = safeMessage(err);
        store.audit('worker_failed', { message }, row.ASSET_CASE_ID);
        store.enqueueReview({
          batchId, assetCaseId: row.ASSET_CASE_ID, proposalIds: [],
          title: `Heir research needs a person: ${row.ASSET_CASE_ID}`,
          note: `${message} No case status was changed. Do not contact anyone. Do not file a claim.`,
        });
      }
    });
    await runtime.finish();
    const counts = store.counts();
    return {
      batchId,
      outputPath: path.resolve(outputPath),
      runtime: runtime.name,
      cases: counts.cases,
      proposed: counts.proposed,
      conflicts: counts.conflicts,
      reviewQueued: counts.reviewQueued,
      deferred: counters.deferred,
      failed: counters.failed,
    };
  } finally {
    store.close();
  }
}

async function collectHits(search: SearchAdapter, queries: string[], onBlocked: (blocked: { url: string; reason: string }[]) => void): Promise<SearchHit[]> {
  const kept: SearchHit[] = [];
  const seen = new Set<string>();
  for (const query of queries) {
    const { kept: ok, blocked } = filterHits(await search.search(query, { limit: 5 }));
    if (blocked.length) onBlocked(blocked);
    for (const hit of ok) {
      if (seen.has(hit.url)) continue;
      seen.add(hit.url);
      kept.push(hit);
    }
  }
  return kept.slice(0, 8);
}

function defaultRuntime(store: HeirStore, env: NodeJS.ProcessEnv, name: ReturnType<typeof runtimeName>): SwarmRuntime {
  if (name === 'cloudroom') {
    return createCloudroomRuntime(createHttpCloudroomClient(env), {
      harness: cloudroomHarness(env),
      end: env.HEIR_CLOUDROOM_END === 'sleep' ? 'sleep' : 'close',
    });
  }
  return createBothqRuntime(store, env);
}

