import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import { badJson } from './lib/http-errors.js';
import { optionalJsonBody } from './lib/json-body.js';
import { cardBrief, cardShown, createCard, deleteCard, getCard, listCards, updateCard } from './board.js';
import { ProjectError } from './projects.js';
import { listReviews } from './bot-reviews.js';
import { guard, startWork } from './routes-launch.js';

/**
 * /api/board: the project board (kanban). Bots use the board_* tools instead; these routes always act as
 * the signed-in person, who is the only one allowed to move a card to Done.
 */
export const boardApi = new Hono<AuthVars>();
boardApi.use('*', requireUser);

/** ?project=<id> for one project, ?project=none for cards with no project; leave it out for every card. */
boardApi.get('/', (c) => {
  const p = c.req.query('project');
  return c.json({ cards: listCards(c.get('user').id, { projectId: p === undefined || p === '' ? undefined : p === 'none' ? null : p }) });
});

/** Performance reviews for every bot, from the board's history. ?days= (1–365, default 30). Registered before /:id. */
boardApi.get('/reviews', (c) => c.json(listReviews(c.get('user').id, Number(c.req.query('days') ?? 30))));

// A body that is not JSON is a 400 at any size: past the edge's cap (json-body.ts) it would otherwise read as {}.
boardApi.post('/', (c) => guard(c, async () => {
  const b = await optionalJsonBody(c);
  return b ? c.json({ card: createCard(c.get('user').id, b) }, 201) : badJson(c);
}));

boardApi.patch('/:id', (c) => guard(c, async () => {
  const b = await optionalJsonBody(c);
  return b ? c.json({ card: updateCard(c.get('user').id, c.req.param('id'), b) }) : badJson(c);
}));

boardApi.delete('/:id', (c) => (deleteCard(c.get('user').id, c.req.param('id')) ? c.json({ ok: true }) : c.json({ error: 'Card not found.' }, 404)));

/**
 * Start: hand the card to its bot. The card moves to In progress and the bot gets the card (with its project's
 * notes and skills, through the same path as starting work in a project) and how to send it back for review.
 */
boardApi.post('/:id/start', (c) => guard(c, async () => {
  const userId = c.get('user').id;
  const card = getCard(userId, c.req.param('id'));
  if (!card) throw new ProjectError('Card not found.', 404);
  if (!card.botId) throw new ProjectError('Assign the card to a bot first.');
  // Only work that hasn't started: a card already In progress has a bot on it, and one in Review waits for the person (Send back first).
  if (card.stage !== 'backlog' && card.stage !== 'todo') throw new ProjectError(card.stage === 'done' ? 'That card is done. Move it back to start it again.' : card.stage === 'review' ? 'That card is waiting for your review. Send it back first.' : 'That card is already in progress.', 409);
  // Checks the bot and the project's workspace before the card moves, so a refused start leaves it where it was.
  const started = startWork(userId, { botId: card.botId, projectId: card.projectId, prompt: cardBrief(card) }, undefined, { shown: cardShown(card) });
  return c.json({ ok: true, ...started, card: updateCard(userId, card.id, { stage: 'doing' }) });
}));
