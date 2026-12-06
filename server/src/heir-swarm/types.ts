/**
 * LostAssets / QuantaCore heir working-copy columns. Imported rows are a private snapshot.
 * The swarm adds UNVERIFIED proposals beside them and never updates the snapshot.
 */

export const CASE_COLUMNS = [
  'ASSET_CASE_ID', 'ASSET_RANK', 'PROPERTY_ID', 'OWNER_NAME', 'OWNER_NAME_RAW', 'PROPERTY_TYPE',
  'CASH_REPORTED', 'CURRENT_CASH_BALANCE', 'HOLDER_NAME', 'OWNER_CITY', 'OWNER_STATE', 'OWNER_ZIP',
  'CASE_STATUS', 'DECEASED_STATUS', 'IDENTITY_STATUS', 'HEIR_STATUS', 'CONTACT_STATUS', 'NEXT_ACTION',
  'REVIEWER', 'NOTES',
] as const;

export const PERSON_COLUMNS = [
  'PERSON_ID', 'FULL_NAME', 'ROLE', 'RELATIONSHIP_CLAIMED', 'RELATIONSHIP_STATUS', 'IDENTITY_STATUS',
  'LOCATION_GENERALIZED', 'SOURCE_REFERENCE', 'CONTACT_STATUS', 'DO_NOT_CONTACT',
] as const;

export const LINK_COLUMNS = [
  'LINK_ID', 'ASSET_CASE_ID', 'PERSON_ID', 'LINK_ROLE', 'RELATIONSHIP_TO_SOURCE_OWNER', 'LINK_STATUS',
  'LINK_CONFIDENCE', 'PRIMARY_CANDIDATE_FLAG',
] as const;

export const EVIDENCE_COLUMNS = [
  'EVIDENCE_ID', 'SOURCE_TYPE', 'SOURCE_REFERENCE', 'RETRIEVED_AT', 'FACTUAL_EXCERPT', 'SUPPORTS_CLAIM',
  'RELIABILITY', 'REVIEW_STATUS',
] as const;

export const REVIEW_LOG_COLUMNS = [
  'CHECKPOINT', 'STATUS', 'DECISION_OR_FINDING', 'NEXT_ACTION',
] as const;

/** Status columns a bot must not rewrite. The whole imported row is immutable; these are the ones a reviewer cares about. */
export const LOCKED_CASE_COLUMNS = ['CASE_STATUS', 'DECEASED_STATUS', 'IDENTITY_STATUS', 'HEIR_STATUS', 'CONTACT_STATUS', 'NEXT_ACTION', 'REVIEWER', 'NOTES'] as const;

export type CaseColumn = (typeof CASE_COLUMNS)[number];
export type PersonColumn = (typeof PERSON_COLUMNS)[number];
export type LinkColumn = (typeof LINK_COLUMNS)[number];
export type EvidenceColumn = (typeof EVIDENCE_COLUMNS)[number];
export type ReviewLogColumn = (typeof REVIEW_LOG_COLUMNS)[number];

export type CaseRow = Record<CaseColumn, string>;
export type PersonRow = Record<PersonColumn, string>;
export type LinkRow = Record<LinkColumn, string>;
export type EvidenceRow = Record<EvidenceColumn, string>;
export type ReviewLogRow = Record<ReviewLogColumn, string> & { REVIEW_LOG_ID?: string; ASSET_CASE_ID?: string };

export interface CaseBatch {
  cases: CaseRow[];
  people: PersonRow[];
  links: LinkRow[];
  evidence: EvidenceRow[];
  reviewLog: ReviewLogRow[];
}

export const SOURCE_TYPES = ['obituary', 'probate_index', 'sco_property_record', 'opencorporates', 'business_filing', 'public_web'] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

export const BOARD_STAGES = ['backlog', 'todo', 'doing', 'review', 'done'] as const;
export type BoardStage = (typeof BOARD_STAGES)[number];
/** Same gate as board.ts: a bot may move a card among these, never to or from Done. */
export const BOT_REVIEW_STAGES = ['todo', 'doing', 'review'] as const;

export type ActorKind = 'bot' | 'user';

export interface FindingPerson {
  fullName: string;
  role: string;
  relationshipClaimed: string;
  locationGeneralized: string;
  confidence: number;
  sourceUrl: string;
  excerpt: string;
  sourceType: string;
  /** A public clue copied from a source. The swarm never uses it to contact anyone. */
  publicContactClue: string;
}

export interface AddressClue {
  text: string;
  sourceUrl: string;
  excerpt: string;
  sourceType: string;
  confidence: number;
}

export interface Findings {
  ownerVital: 'alive' | 'deceased' | 'unknown';
  confidence: number;
  summary: string;
  people: FindingPerson[];
  addressClues: AddressClue[];
  /** Notes about fields the parser stripped (outreach, claim filing). */
  stripped: string[];
}

export interface SwarmReport {
  batchId: string;
  outputPath: string;
  runtime: 'bothq' | 'cloudroom';
  cases: number;
  proposed: number;
  conflicts: number;
  reviewQueued: number;
  deferred: number;
  failed: number;
}
