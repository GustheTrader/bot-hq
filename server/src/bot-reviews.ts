import { db, now } from './db.js';
import type { BotReview, BoardStage } from './types.js';
import './board.js'; // creates board_moves
import { researchStats } from './research-loop.js';

/**
 * Performance reviews for bots, worked out from the board's history (board_moves): how much a bot picked up, how
 * often its work was approved the first time, how long it waited in Review, how long cards took end to end, and
 * what the person said when they sent something back.
 *
 * Nothing here is stored: a review is recomputed from the moves each time, so it always matches the board.
 */

const DAY = 86_400_000;
/** A card In progress with no change for this long counts as stuck. */
export const STUCK_AFTER_MS = 3 * DAY;
/** Fewer decisions (approvals + send-backs) than this is too little to judge. */
export const MIN_DECISIONS = 3;
const FEEDBACK_SHOWN = 5;

interface Move { id?: number; card_id: string; title: string; bot_id: string | null; from_stage: BoardStage | null; to_stage: BoardStage; actor: string; reason: string; at: number }

const isSendBack = (m: Move) => m.from_stage === 'review' && m.to_stage !== 'done' && m.actor === 'user';
const isApproval = (m: Move) => m.from_stage === 'review' && m.to_stage === 'done';
const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);

function verdictFor(decisions: number, firstPassRate: number | null): Pick<BotReview, 'verdict' | 'summary'> {
  if (decisions === 0) return { verdict: 'new', summary: 'No reviewed work yet.' };
  if (decisions < MIN_DECISIONS || firstPassRate === null) return { verdict: 'new', summary: `Too little reviewed work to judge (${decisions} decision${decisions === 1 ? '' : 's'}).` };
  const pct = Math.round(firstPassRate * 100);
  if (firstPassRate >= 0.8) return { verdict: 'strong', summary: `${pct}% approved the first time.` };
  if (firstPassRate >= 0.5) return { verdict: 'steady', summary: `${pct}% approved the first time; some work comes back.` };
  return { verdict: 'coaching', summary: `Only ${pct}% approved the first time: read the send-back reasons and tighten its instructions or skills.` };
}

/**
 * Reviews for the person's bots (or just `onlyBotId`) over the last `days` days (1–365).
 *
 * Only cards with a move in the period are read, but each with its whole history: a card approved this month
 * may have been sent back last month. So the cost follows recent work, not everything ever moved.
 */
export function listReviews(userId: string, days = 30, at = now(), onlyBotId?: string): { since: number; days: number; bots: BotReview[] } {
  const d = Math.min(365, Math.max(1, Math.round(Number.isFinite(days) ? days : 30)));
  const since = at - d * DAY;
  // `hidden` comes from a later migration; skip the filter on a database that doesn't have it yet.
  const hasHidden = (db.prepare('PRAGMA table_info(bots)').all() as { name: string }[]).some((c) => c.name === 'hidden');
  const bots = (db.prepare(`SELECT id, name FROM bots WHERE user_id=? AND COALESCE(kind,'agent') <> 'team'${hasHidden ? ' AND COALESCE(hidden,0)=0' : ''} ORDER BY created_at`).all(userId) as { id: string; name: string }[])
    .filter((b) => !onlyBotId || b.id === onlyBotId);
  const recent = onlyBotId ? 'SELECT DISTINCT card_id FROM board_moves WHERE user_id=? AND at>=? AND bot_id=?' : 'SELECT DISTINCT card_id FROM board_moves WHERE user_id=? AND at>=?';
  const moves = db.prepare(`SELECT id, card_id, title, bot_id, from_stage, to_stage, actor, reason, at FROM board_moves WHERE user_id=? AND card_id IN (${recent}) ORDER BY at, id`)
    .all(userId, userId, since, ...(onlyBotId ? [onlyBotId] : [])) as Move[];
  const byCard = new Map<string, Move[]>();
  for (const m of moves) (byCard.get(m.card_id) ?? byCard.set(m.card_id, []).get(m.card_id)!).push(m);
  /** The card's moves before `m`, newest first (by position in the ordered history, so same-millisecond moves keep their order). */
  const before = (m: Move) => { const h = byCard.get(m.card_id) ?? []; return h.slice(0, h.indexOf(m)).reverse(); };
  const cards = db.prepare('SELECT bot_id, stage, updated_at FROM board_cards WHERE user_id=? AND bot_id IS NOT NULL').all(userId) as { bot_id: string; stage: BoardStage; updated_at: number }[];

  const out = bots.map((b): BotReview => {
    const mine = moves.filter((m) => m.bot_id === b.id && m.at >= since);
    const started = new Set(mine.filter((m) => m.to_stage === 'doing').map((m) => m.card_id)).size;
    const handedIn = mine.filter((m) => m.to_stage === 'review').length;
    const approvals = mine.filter(isApproval);
    const sendBacks = mine.filter(isSendBack);

    // First time right: this bot's approved card was never sent back while it was this bot's (another bot's
    // send-backs before a reassignment don't count against it). Judged at the card's latest approval.
    const latestApproval = new Map<string, Move>();
    for (const m of approvals) latestApproval.set(m.card_id, m);
    const firstPass = [...latestApproval.values()].filter((done) => !before(done).some((m) => isSendBack(m) && m.bot_id === b.id)).length;

    // Waiting in Review: from the card entering Review to the person deciding.
    const waits: number[] = [];
    for (const m of [...approvals, ...sendBacks]) {
      const entered = before(m).find((x) => x.to_stage === 'review');
      if (entered) waits.push(m.at - entered.at);
    }
    // End to end: from this bot first starting the card to its approval.
    const cycles: number[] = [];
    for (const m of approvals) {
      const starts = before(m).filter((x) => x.to_stage === 'doing' && x.bot_id === b.id);
      const first = starts[starts.length - 1];
      if (first) cycles.push(m.at - first.at);
    }
    const approvedCards = [...latestApproval.keys()];

    const current = cards.filter((c) => c.bot_id === b.id);
    const firstPassRate = approvedCards.length ? firstPass / approvedCards.length : null;
    const decisions = approvals.length + sendBacks.length;
    return {
      botId: b.id,
      name: b.name,
      started,
      handedIn,
      approved: approvals.length,
      sentBack: sendBacks.length,
      firstPassRate,
      avgReviewWaitMs: avg(waits),
      avgCycleMs: avg(cycles),
      open: current.filter((c) => c.stage !== 'done').length,
      inReview: current.filter((c) => c.stage === 'review').length,
      stuck: current.filter((c) => c.stage === 'doing' && at - c.updated_at >= STUCK_AFTER_MS).length,
      feedback: sendBacks.filter((m) => m.reason).slice(-FEEDBACK_SHOWN).reverse().map((m) => ({ cardId: m.card_id, title: m.title, reason: m.reason, at: m.at })),
      ...verdictFor(decisions, firstPassRate),
      research: researchStats(userId, b.id, since),
    };
  });
  // Bots with the most reviewed work first, then by name.
  out.sort((a, b) => b.approved + b.sentBack - (a.approved + a.sentBack) || a.name.localeCompare(b.name));
  return { since, days: d, bots: out };
}

/** The most recent send-back reason for each card that is back with its bot, so the bot sees why. */
export function lastSendBacks(userId: string, cardIds: string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (!cardIds.length) return out;
  // Only each card's latest move (ids grow with every insert), and only while that move is the send-back itself:
  // once the bot moves on, the reason is history.
  const rows = db.prepare(`SELECT card_id, from_stage, to_stage, actor, reason FROM board_moves WHERE id IN (SELECT MAX(id) FROM board_moves WHERE user_id=? AND card_id IN (${cardIds.map(() => '?').join(',')}) GROUP BY card_id)`).all(userId, ...cardIds) as Move[];
  for (const m of rows) if (isSendBack(m) && m.reason) out.set(m.card_id, m.reason);
  return out;
}

/** A plain-text review a bot can read about itself (the my_review tool). */
export function reviewText(r: BotReview, days: number): string {
  const pct = r.firstPassRate === null ? 'n/a' : `${Math.round(r.firstPassRate * 100)}%`;
  const hours = (ms: number | null) => (ms === null ? 'n/a' : ms < 3_600_000 ? `${Math.max(1, Math.round(ms / 60_000))} min` : `${(ms / 3_600_000).toFixed(1)} h`);
  const lines = [
    `Your review for the last ${days} days: ${r.summary}`,
    `Started ${r.started}, handed in ${r.handedIn}, approved ${r.approved}, sent back ${r.sentBack}. First-time approval: ${pct}.`,
    `Average wait in Review: ${hours(r.avgReviewWaitMs)}. Average start to approval: ${hours(r.avgCycleMs)}.`,
    `Now: ${r.open} open, ${r.inReview} waiting for review, ${r.stuck} in progress with no change for 3+ days.`,
  ];
  if (r.research) {
    const x = r.research;
    lines.push(`Research: ${x.runs} run${x.runs === 1 ? '' : 's'}, ${x.done} done, ${x.failed} failed, ${x.waiting} waiting for a person.${x.avgCited !== null ? ` On average ${x.avgCited} sources cited per report.` : ''}${x.madeUpCitations ? ` ${x.madeUpCitations} made-up citations were caught and removed.` : ''}${x.unsupportedAxioms ? ` ${x.unsupportedAxioms} first-principles axioms had no real evidence.` : ''}`);
  }
  if (r.feedback.length) lines.push('', 'Why work was sent back (newest first):', ...r.feedback.map((f) => `- ${f.title}: ${f.reason}`));
  return lines.join('\n');
}
