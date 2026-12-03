/**
 * Private proposal store. Imported case, person, link, evidence, and review-log rows are insert-only.
 * Findings land in proposed_updates with VERIFICATION = UNVERIFIED, plus a review-queue card.
 * A person can move that card to Done. That approves the proposal and still does not rewrite the case.
 */

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { newId } from '../lib/ids.js';
import { assertOutputPathAllowed, HeirSwarmError } from './safety.js';
import { grokCaps, type RuntimeName } from './config.js';
import {
  BOARD_STAGES, BOT_REVIEW_STAGES, CASE_COLUMNS, EVIDENCE_COLUMNS, LINK_COLUMNS, LOCKED_CASE_COLUMNS,
  PERSON_COLUMNS, REVIEW_LOG_COLUMNS,
  type ActorKind, type BoardStage, type CaseBatch, type CaseRow,
} from './types.js';

const DAY_MS = 86_400_000;
const OPEN_STATUS = ['queued', 'running', 'needs_input'];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cases (
  ${CASE_COLUMNS.map((c) => `${c} TEXT NOT NULL DEFAULT ''`).join(', ')},
  PRIMARY KEY (ASSET_CASE_ID)
);
CREATE TABLE IF NOT EXISTS people (
  ${PERSON_COLUMNS.map((c) => `${c} TEXT NOT NULL DEFAULT ''`).join(', ')},
  PRIMARY KEY (PERSON_ID)
);
CREATE TABLE IF NOT EXISTS links (
  ${LINK_COLUMNS.map((c) => `${c} TEXT NOT NULL DEFAULT ''`).join(', ')},
  PRIMARY KEY (LINK_ID)
);
CREATE TABLE IF NOT EXISTS evidence (
  ${EVIDENCE_COLUMNS.map((c) => `${c} TEXT NOT NULL DEFAULT ''`).join(', ')},
  ASSET_CASE_ID TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (EVIDENCE_ID)
);
CREATE TABLE IF NOT EXISTS review_log (
  REVIEW_LOG_ID TEXT PRIMARY KEY,
  ASSET_CASE_ID TEXT NOT NULL DEFAULT '',
  ${REVIEW_LOG_COLUMNS.map((c) => `${c} TEXT NOT NULL DEFAULT ''`).join(', ')}
);
CREATE TABLE IF NOT EXISTS proposed_updates (
  PROPOSAL_ID TEXT PRIMARY KEY,
  BATCH_ID TEXT NOT NULL,
  ASSET_CASE_ID TEXT NOT NULL,
  KIND TEXT NOT NULL,
  VERIFICATION TEXT NOT NULL DEFAULT 'UNVERIFIED',
  DEDUPE_KEY TEXT NOT NULL,
  CONFLICT_ID TEXT,
  PAYLOAD_JSON TEXT NOT NULL,
  CREATED_AT INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS proposed_dedupe ON proposed_updates (ASSET_CASE_ID, DEDUPE_KEY);
CREATE TABLE IF NOT EXISTS conflicts (
  CONFLICT_ID TEXT PRIMARY KEY,
  BATCH_ID TEXT NOT NULL,
  ASSET_CASE_ID TEXT NOT NULL,
  KIND TEXT NOT NULL,
  EXISTING_REF TEXT NOT NULL,
  PROPOSED_REF TEXT NOT NULL,
  DETAIL TEXT NOT NULL,
  CREATED_AT INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS review_queue (
  QUEUE_ID TEXT PRIMARY KEY,
  ASSET_CASE_ID TEXT NOT NULL,
  BATCH_ID TEXT NOT NULL,
  STAGE TEXT NOT NULL DEFAULT 'review',
  TITLE TEXT NOT NULL,
  NOTE TEXT NOT NULL,
  STATUS TEXT NOT NULL DEFAULT 'pending',
  ACTOR TEXT,
  PROPOSAL_IDS TEXT NOT NULL DEFAULT '[]',
  CREATED_AT INTEGER NOT NULL,
  DECIDED_AT INTEGER
);
CREATE TABLE IF NOT EXISTS audit_log (
  AUDIT_ID TEXT PRIMARY KEY,
  AT INTEGER NOT NULL,
  ACTOR TEXT NOT NULL,
  ACTION TEXT NOT NULL,
  ASSET_CASE_ID TEXT,
  DETAIL_JSON TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS dispatch_ledger (
  ROW_ID TEXT PRIMARY KEY,
  GROUP_ID TEXT NOT NULL,
  PARENT_BOT_ID TEXT NOT NULL,
  BOT_ID TEXT NOT NULL,
  KIND TEXT NOT NULL,
  SOURCE_REF TEXT NOT NULL,
  STATUS TEXT NOT NULL,
  CREATED_AT INTEGER NOT NULL,
  FINISHED_AT INTEGER
);
CREATE INDEX IF NOT EXISTS dispatch_source ON dispatch_ledger (SOURCE_REF, KIND);
`;

const IMMUTABLE = ['cases', 'people', 'links', 'evidence', 'review_log'] as const;

function trigger(table: string): string {
  return `
CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
BEGIN
  SELECT RAISE(ABORT, '${table} rows are immutable');
END;
CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
BEGIN
  SELECT RAISE(ABORT, '${table} rows are immutable');
END;`;
}

export interface ReserveOk { ok: true; dispatchId: string; replayed: boolean }
export interface ReserveNo { ok: false; reason: 'bot queue full' | 'daily cap reached' | 'bot not allowed' | 'max subagents' }
export type ReserveResult = ReserveOk | ReserveNo;

export interface ProposalInput {
  batchId: string;
  assetCaseId: string;
  kind: 'person' | 'link' | 'evidence' | 'review';
  dedupeKey: string;
  payload: Record<string, string>;
  conflictId?: string | null;
}

export class HeirStore {
  readonly db: Database.Database;

  constructor(readonly file: string, private nowFn: () => number = Date.now) {
    assertOutputPathAllowed(file);
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(SCHEMA);
    for (const table of IMMUTABLE) this.db.exec(trigger(table));
  }

  close() { this.db.close(); }

  private now() { return this.nowFn(); }

  audit(action: string, detail: unknown, assetCaseId?: string, actor = 'heir-swarm') {
    this.db.prepare('INSERT INTO audit_log(AUDIT_ID,AT,ACTOR,ACTION,ASSET_CASE_ID,DETAIL_JSON) VALUES (?,?,?,?,?,?)')
      .run(newId('aud'), this.now(), actor, action, assetCaseId ?? null, JSON.stringify(detail ?? {}));
  }

  private insertRow(table: string, columns: readonly string[], row: Record<string, string>, extra: Record<string, string> = {}) {
    const cols = [...columns, ...Object.keys(extra)];
    const values = [...columns.map((c) => row[c] ?? ''), ...Object.values(extra)];
    this.db.prepare(`INSERT INTO ${table}(${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...values);
  }

  importBatch(batch: CaseBatch, batchId: string) {
    const insert = this.db.transaction(() => {
      for (const row of batch.cases) {
        const existing = this.db.prepare('SELECT * FROM cases WHERE ASSET_CASE_ID=?').get(row.ASSET_CASE_ID) as CaseRow | undefined;
        if (!existing) {
          this.insertRow('cases', CASE_COLUMNS, row);
          this.audit('case_imported', { batchId }, row.ASSET_CASE_ID);
          continue;
        }
        const drift = LOCKED_CASE_COLUMNS.filter((column) => (existing[column] ?? '') !== (row[column] ?? ''));
        this.audit('case_status_preserved', { batchId, drift, kept: true }, row.ASSET_CASE_ID);
      }
      for (const row of batch.people) {
        const existing = this.db.prepare('SELECT PERSON_ID FROM people WHERE PERSON_ID=?').get(row.PERSON_ID);
        if (existing) this.audit('person_preserved', { batchId, personId: row.PERSON_ID });
        else this.insertRow('people', PERSON_COLUMNS, row);
      }
      for (const row of batch.links) {
        const existing = this.db.prepare('SELECT LINK_ID FROM links WHERE LINK_ID=?').get(row.LINK_ID);
        if (!existing) this.insertRow('links', LINK_COLUMNS, row);
      }
      for (const row of batch.evidence) {
        const id = row.EVIDENCE_ID || newId('ev');
        const existing = this.db.prepare('SELECT EVIDENCE_ID FROM evidence WHERE EVIDENCE_ID=?').get(id);
        if (!existing) this.insertRow('evidence', EVIDENCE_COLUMNS, { ...row, EVIDENCE_ID: id });
      }
      for (const row of batch.reviewLog) {
        const id = row.REVIEW_LOG_ID || newId('rlog');
        const existing = this.db.prepare('SELECT REVIEW_LOG_ID FROM review_log WHERE REVIEW_LOG_ID=?').get(id);
        if (!existing) {
          this.db.prepare(`INSERT INTO review_log(REVIEW_LOG_ID,ASSET_CASE_ID,${REVIEW_LOG_COLUMNS.join(',')}) VALUES (?,?,${REVIEW_LOG_COLUMNS.map(() => '?').join(',')})`)
            .run(id, row.ASSET_CASE_ID ?? '', ...REVIEW_LOG_COLUMNS.map((c) => row[c] ?? ''));
        }
      }
    });
    insert();
  }

  caseRow(id: string): CaseRow | undefined {
    return this.db.prepare('SELECT * FROM cases WHERE ASSET_CASE_ID=?').get(id) as CaseRow | undefined;
  }

  peopleForCase(caseId: string): Record<string, string>[] {
    return this.db.prepare(`SELECT p.* FROM people p JOIN links l ON l.PERSON_ID=p.PERSON_ID WHERE l.ASSET_CASE_ID=?`).all(caseId) as Record<string, string>[];
  }

  allPeople(): Record<string, string>[] {
    return this.db.prepare('SELECT * FROM people').all() as Record<string, string>[];
  }

  linksFor(caseId: string, personId: string): Record<string, string>[] {
    return this.db.prepare('SELECT * FROM links WHERE ASSET_CASE_ID=? AND PERSON_ID=?').all(caseId, personId) as Record<string, string>[];
  }

  addConflict(input: { batchId: string; assetCaseId: string; kind: string; existingRef: string; proposedRef: string; detail: string }): string {
    const id = newId('conf');
    this.db.prepare('INSERT INTO conflicts(CONFLICT_ID,BATCH_ID,ASSET_CASE_ID,KIND,EXISTING_REF,PROPOSED_REF,DETAIL,CREATED_AT) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, input.batchId, input.assetCaseId, input.kind, input.existingRef, input.proposedRef, input.detail, this.now());
    this.audit('conflict_recorded', { conflictId: id, kind: input.kind, detail: input.detail }, input.assetCaseId);
    return id;
  }

  /** Insert an UNVERIFIED proposal. A repeated dedupe key is kept once and audited. */
  addProposal(input: ProposalInput): { inserted: boolean; proposalId: string } {
    const existing = this.db.prepare('SELECT PROPOSAL_ID FROM proposed_updates WHERE ASSET_CASE_ID=? AND DEDUPE_KEY=?').get(input.assetCaseId, input.dedupeKey) as { PROPOSAL_ID: string } | undefined;
    if (existing) {
      this.audit('deduped', { proposalId: existing.PROPOSAL_ID, dedupeKey: input.dedupeKey, kind: input.kind }, input.assetCaseId);
      return { inserted: false, proposalId: existing.PROPOSAL_ID };
    }
    const proposalId = newId('prop');
    const payload = { ...input.payload, VERIFICATION: 'UNVERIFIED' };
    this.db.prepare('INSERT INTO proposed_updates(PROPOSAL_ID,BATCH_ID,ASSET_CASE_ID,KIND,VERIFICATION,DEDUPE_KEY,CONFLICT_ID,PAYLOAD_JSON,CREATED_AT) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(proposalId, input.batchId, input.assetCaseId, input.kind, 'UNVERIFIED', input.dedupeKey, input.conflictId ?? null, JSON.stringify(payload), this.now());
    this.audit('proposal_written', { proposalId, kind: input.kind, dedupeKey: input.dedupeKey }, input.assetCaseId);
    return { inserted: true, proposalId };
  }

  proposalsFor(caseId: string): { PROPOSAL_ID: string; KIND: string; VERIFICATION: string; PAYLOAD_JSON: string; DEDUPE_KEY: string }[] {
    return this.db.prepare('SELECT PROPOSAL_ID,KIND,VERIFICATION,PAYLOAD_JSON,DEDUPE_KEY FROM proposed_updates WHERE ASSET_CASE_ID=? ORDER BY CREATED_AT').all(caseId) as never;
  }

  enqueueReview(input: { batchId: string; assetCaseId: string; title: string; note: string; proposalIds: string[] }): string {
    const id = newId('rev');
    this.db.prepare('INSERT INTO review_queue(QUEUE_ID,ASSET_CASE_ID,BATCH_ID,STAGE,TITLE,NOTE,STATUS,PROPOSAL_IDS,CREATED_AT) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, input.assetCaseId, input.batchId, 'review', input.title, input.note, 'pending', JSON.stringify(input.proposalIds), this.now());
    this.audit('review_enqueued', { queueId: id, stage: 'review' }, input.assetCaseId);
    return id;
  }

  /**
   * Board gate, matching board.ts: only a person moves a card to Done (or back out of it).
   * Approving marks proposals APPROVED. It does not update cases, people, links, evidence, or review_log.
   */
  decideReview(queueId: string, actor: ActorKind, stage: BoardStage, note?: string) {
    const row = this.db.prepare('SELECT * FROM review_queue WHERE QUEUE_ID=?').get(queueId) as { STAGE: string; ASSET_CASE_ID: string; PROPOSAL_IDS: string; NOTE: string } | undefined;
    if (!row) throw new HeirSwarmError('Review card not found.', 'review');
    if (!(BOARD_STAGES as readonly string[]).includes(stage)) throw new HeirSwarmError('Unknown column.', 'review');
    if (actor === 'bot') {
      if (row.STAGE === 'done') throw new HeirSwarmError('That card is done; only a person reopens it.', 'review_gate');
      if (!(BOT_REVIEW_STAGES as readonly string[]).includes(stage)) throw new HeirSwarmError('Only a person moves a card to Done.', 'review_gate');
    }
    const nextNote = note ? `${row.NOTE}\n${note}` : row.NOTE;
    const status = stage === 'done' ? 'approved' : 'pending';
    this.db.prepare('UPDATE review_queue SET STAGE=?, ACTOR=?, NOTE=?, STATUS=?, DECIDED_AT=? WHERE QUEUE_ID=?')
      .run(stage, actor, nextNote, status, stage === 'done' ? this.now() : null, queueId);
    if (actor === 'user' && stage === 'done') {
      const ids = JSON.parse(row.PROPOSAL_IDS) as string[];
      for (const id of ids) {
        this.db.prepare("UPDATE proposed_updates SET VERIFICATION='APPROVED' WHERE PROPOSAL_ID=? AND VERIFICATION='UNVERIFIED'").run(id);
      }
    }
    this.audit('review_decision', { queueId, actor, stage }, row.ASSET_CASE_ID, actor);
  }

  /**
   * Bot HQ Grok-bridge caps (GROK_MAX_OPEN_PER_BOT, GROK_MAX_JOBS_PER_DAY) plus the subagent cap of 4.
   * One worker takes one open Grok job and one subagent slot. Daily count is a rolling 24h of accepted jobs.
   */
  reserveDispatch(input: {
    env: NodeJS.ProcessEnv;
    parentBotId: string;
    botId: string;
    sourceRef: string;
    allowlist: Set<string> | null;
    maxSubagents: number;
  }): ReserveResult {
    const caps = grokCaps(input.env);
    return this.db.transaction(() => {
      const prior = this.db.prepare("SELECT GROUP_ID FROM dispatch_ledger WHERE SOURCE_REF=? AND KIND='grok_job'").get(input.sourceRef) as { GROUP_ID: string } | undefined;
      if (prior) return { ok: true as const, dispatchId: prior.GROUP_ID, replayed: true };
      if (input.allowlist && !input.allowlist.has(input.botId)) return { ok: false as const, reason: 'bot not allowed' as const };
      const open = (this.db.prepare(`SELECT COUNT(*) n FROM dispatch_ledger WHERE KIND='grok_job' AND BOT_ID=? AND STATUS IN (${OPEN_STATUS.map(() => '?').join(',')})`).get(input.botId, ...OPEN_STATUS) as { n: number }).n;
      if (open >= caps.openPerBot) return { ok: false as const, reason: 'bot queue full' as const };
      const day = (this.db.prepare("SELECT COUNT(*) n FROM dispatch_ledger WHERE KIND='grok_job' AND CREATED_AT>?").get(this.now() - DAY_MS) as { n: number }).n;
      if (day >= caps.perDay) return { ok: false as const, reason: 'daily cap reached' as const };
      const subs = (this.db.prepare(`SELECT COUNT(*) n FROM dispatch_ledger WHERE KIND='subagent' AND PARENT_BOT_ID=? AND STATUS IN (${OPEN_STATUS.map(() => '?').join(',')})`).get(input.parentBotId, ...OPEN_STATUS) as { n: number }).n;
      if (subs >= input.maxSubagents) return { ok: false as const, reason: 'max subagents' as const };
      const groupId = newId('job');
      const at = this.now();
      const insert = this.db.prepare('INSERT INTO dispatch_ledger(ROW_ID,GROUP_ID,PARENT_BOT_ID,BOT_ID,KIND,SOURCE_REF,STATUS,CREATED_AT) VALUES (?,?,?,?,?,?,?,?)');
      insert.run(newId('dsp'), groupId, input.parentBotId, input.botId, 'grok_job', input.sourceRef, 'running', at);
      insert.run(newId('dsp'), groupId, input.parentBotId, input.botId, 'subagent', input.sourceRef, 'running', at);
      return { ok: true as const, dispatchId: groupId, replayed: false };
    })();
  }

  finishDispatch(groupId: string, status: 'done' | 'error') {
    this.db.prepare("UPDATE dispatch_ledger SET STATUS=?, FINISHED_AT=? WHERE GROUP_ID=? AND STATUS IN ('queued','running','needs_input')")
      .run(status, this.now(), groupId);
  }

  openSubagents(parentBotId: string): number {
    return (this.db.prepare(`SELECT COUNT(*) n FROM dispatch_ledger WHERE KIND='subagent' AND PARENT_BOT_ID=? AND STATUS IN (${OPEN_STATUS.map(() => '?').join(',')})`).get(parentBotId, ...OPEN_STATUS) as { n: number }).n;
  }

  setMeta(key: string, value: string) {
    this.db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
  }

  counts() {
    const n = (sql: string) => (this.db.prepare(sql).get() as { n: number }).n;
    return {
      cases: n('SELECT COUNT(*) n FROM cases'),
      proposed: n('SELECT COUNT(*) n FROM proposed_updates'),
      conflicts: n('SELECT COUNT(*) n FROM conflicts'),
      reviewQueued: n("SELECT COUNT(*) n FROM review_queue"),
      unverified: n("SELECT COUNT(*) n FROM proposed_updates WHERE VERIFICATION='UNVERIFIED'"),
      approved: n("SELECT COUNT(*) n FROM proposed_updates WHERE VERIFICATION='APPROVED'"),
    };
  }
}

export function openStore(file: string, nowFn?: () => number): HeirStore {
  return new HeirStore(file, nowFn);
}

export function rememberRuntime(store: HeirStore, runtime: RuntimeName) {
  store.setMeta('runtime', runtime);
}
