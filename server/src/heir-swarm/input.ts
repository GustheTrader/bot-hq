/**
 * Read a batch of heir cases from a CSV directory, a SQLite file, or a DuckDB file.
 * The default path is the fixture directory in this repo. Live databases are not opened here.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { sha256 } from '../lib/ids.js';
import { HeirSwarmError, SafetyError } from './safety.js';
import { DEFAULT_INPUT } from './config.js';
import {
  CASE_COLUMNS, EVIDENCE_COLUMNS, LINK_COLUMNS, PERSON_COLUMNS, REVIEW_LOG_COLUMNS,
  type CaseBatch, type CaseRow, type EvidenceRow, type LinkRow, type PersonRow, type ReviewLogRow,
} from './types.js';

const LIVE_ROOTS = ['/var/lib/lostassets', '/home/lostassets', '/home/quanta', '/home/workspace/Archive', '/home/workspace/Projects/bot-hq'];

function isUnder(target: string, root: string): boolean {
  const t = path.resolve(target);
  const r = path.resolve(root);
  return t === r || t.startsWith(r + path.sep);
}

/** The path with every link resolved; as written when it does not exist (yet). */
function realPath(p: string): string {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/** Where heir cases may not be read from, and the repo's own sample cases (overridable in tests). */
export interface InputRules { liveRoots: string[]; fixtures: string }
const DEFAULT_RULES: InputRules = { liveRoots: LIVE_ROOTS, fixtures: DEFAULT_INPUT };

export function assertInputPathAllowed(file: string, rules: InputRules = DEFAULT_RULES): void {
  // Judged by where the path really leads: a link (in the sample folder or anywhere else) to a live database is
  // refused like the database itself.
  const real = realPath(file);
  // The repo's own sample cases: allowed wherever the repo is checked out, also at the live path on a Zo, where
  // the rule below would otherwise refuse them (and every run on defaults with them).
  if (isUnder(real, realPath(rules.fixtures))) return;
  for (const root of rules.liveRoots) {
    if (isUnder(real, root) || isUnder(path.resolve(file), root)) {
      throw new SafetyError(`Refusing to read heir cases from ${root}. Point HEIR_SWARM_INPUT at a fixture or a copy.`);
    }
  }
}

export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const src = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i++; }
        else quoted = false;
      } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') {
      row.push(cell); cell = '';
      if (row.some((part) => part.trim())) rows.push(row);
      row = [];
    } else cell += ch;
  }
  if (cell.length || row.length) {
    row.push(cell);
    if (row.some((part) => part.trim())) rows.push(row);
  }
  if (!rows.length) return [];
  const header = rows[0].map((h) => h.trim());
  return rows.slice(1).filter((r) => r.some((part) => part.trim())).map((r) => {
    const out: Record<string, string> = {};
    header.forEach((h, i) => { if (h) out[h] = (r[i] ?? '').trim(); });
    return out;
  });
}

export function pickColumns<T extends string>(raw: Record<string, string>, columns: readonly T[]): Record<T, string> {
  const lower: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) lower[key.toLowerCase()] = value ?? '';
  const out = {} as Record<T, string>;
  for (const column of columns) {
    const value = lower[column.toLowerCase()];
    out[column] = value == null || value === '' ? '' : String(value);
  }
  return out;
}

function readCsvFile(file: string): Record<string, string>[] {
  if (!fs.existsSync(file)) return [];
  assertInputPathAllowed(file); // each file too: one of them can be a link out of an allowed folder
  return parseCsv(fs.readFileSync(file, 'utf8'));
}

function fromRecords(records: {
  cases: Record<string, string>[];
  people?: Record<string, string>[];
  links?: Record<string, string>[];
  evidence?: Record<string, string>[];
  reviewLog?: Record<string, string>[];
}): CaseBatch {
  const cases = records.cases.map((row) => pickColumns(row, CASE_COLUMNS) as CaseRow).filter((row) => row.ASSET_CASE_ID);
  if (!cases.length) throw new HeirSwarmError('No cases with ASSET_CASE_ID were found in the input.', 'input');
  const people = (records.people ?? []).map((row) => pickColumns(row, PERSON_COLUMNS) as PersonRow).filter((row) => row.PERSON_ID && row.FULL_NAME);
  const links = (records.links ?? []).map((row) => pickColumns(row, LINK_COLUMNS) as LinkRow).filter((row) => row.LINK_ID && row.ASSET_CASE_ID && row.PERSON_ID);
  const evidence = (records.evidence ?? []).map((row) => pickColumns(row, EVIDENCE_COLUMNS) as EvidenceRow).filter((row) => row.EVIDENCE_ID || row.SOURCE_REFERENCE);
  const reviewLog = (records.reviewLog ?? []).map((row) => {
    const base = pickColumns(row, REVIEW_LOG_COLUMNS) as ReviewLogRow;
    const caseId = row.ASSET_CASE_ID ?? row.asset_case_id ?? '';
    base.ASSET_CASE_ID = caseId;
    base.REVIEW_LOG_ID = row.REVIEW_LOG_ID || row.review_log_id || `rl_${sha256(`${caseId}|${base.CHECKPOINT}|${base.STATUS}|${base.DECISION_OR_FINDING}|${base.NEXT_ACTION}`).slice(0, 16)}`;
    return base;
  }).filter((row) => row.CHECKPOINT || row.DECISION_OR_FINDING);
  return { cases, people, links, evidence, reviewLog };
}

function loadDirectory(dir: string): CaseBatch {
  const cases = readCsvFile(path.join(dir, 'cases.csv'));
  if (!cases.length && fs.existsSync(path.join(dir, 'cases.csv')) === false) {
    throw new HeirSwarmError(`No cases.csv in ${dir}.`, 'input');
  }
  return fromRecords({
    cases,
    people: readCsvFile(path.join(dir, 'people.csv')),
    links: readCsvFile(path.join(dir, 'links.csv')),
    evidence: readCsvFile(path.join(dir, 'evidence.csv')),
    reviewLog: readCsvFile(path.join(dir, 'review_log.csv')),
  });
}

function loadSqlite(file: string): CaseBatch {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name.toLowerCase()));
    const all = (name: string) => tables.has(name) ? db.prepare(`SELECT * FROM ${name}`).all() as Record<string, string>[] : [];
    if (!tables.has('cases')) throw new HeirSwarmError('SQLite input has no cases table.', 'input');
    return fromRecords({
      cases: all('cases'),
      people: all('people'),
      links: all('links'),
      evidence: all('evidence'),
      reviewLog: all('review_log'),
    });
  } finally {
    db.close();
  }
}

export type DuckExec = (file: string, sql: string) => string;

export function defaultDuckExec(file: string, sql: string): string {
  return execFileSync('duckdb', ['-json', '-c', sql, file], { encoding: 'utf8' });
}

function duckRows(file: string, table: string, exec: DuckExec): Record<string, string>[] {
  try {
    const text = exec(file, `SELECT * FROM ${table}`);
    const parsed = JSON.parse(text || '[]') as Record<string, unknown>[];
    return parsed.map((row) => {
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(row)) out[key] = value == null ? '' : String(value);
      return out;
    });
  } catch (err) {
    if (table === 'cases') throw new HeirSwarmError(`DuckDB could not read cases: ${(err as Error).message}`, 'input');
    return [];
  }
}

export function loadDuckDb(file: string, exec: DuckExec = defaultDuckExec): CaseBatch {
  return fromRecords({
    cases: duckRows(file, 'cases', exec),
    people: duckRows(file, 'people', exec),
    links: duckRows(file, 'links', exec),
    evidence: duckRows(file, 'evidence', exec),
    reviewLog: duckRows(file, 'review_log', exec),
  });
}

export function loadInput(source: string, deps?: { duckdb?: DuckExec }): CaseBatch {
  assertInputPathAllowed(source);
  if (!fs.existsSync(source)) throw new HeirSwarmError(`Input not found: ${source}`, 'input');
  const stat = fs.statSync(source);
  if (stat.isDirectory()) return loadDirectory(source);
  const ext = path.extname(source).toLowerCase();
  if (ext === '.csv') return fromRecords({ cases: readCsvFile(source) });
  if (ext === '.duckdb' || ext === '.ddb') return loadDuckDb(source, deps?.duckdb);
  return loadSqlite(source);
}
