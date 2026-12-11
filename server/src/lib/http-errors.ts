import type { Context } from 'hono';
import { bodyProblem } from './json-body.js';

/**
 * The answer to a client that sent a body the route cannot use.
 *
 * A body that did not parse is refused in `observeJsonBody` before any handler sees it, so what reaches here is
 * the empty body: routes that accept no body must keep working, so an empty one cannot be refused up front, yet
 * a route that does parse it raises SyntaxError and the client should hear "empty" rather than a 500. The two
 * route that answered a bad body by hand is gone: the edge refuses it first.
 */

const badJson = (c: Context, error = 'The request body is not valid JSON.') => c.json({ error }, 400);

export function handleApiError(err: Error, c: Context) {
  if (err instanceof SyntaxError) {
    const problem = bodyProblem(c);
    if (problem === 'bad') return badJson(c);
    if (problem === 'empty') return badJson(c, 'The request body is empty.');
  }
  const where = `${c.req.method.toUpperCase()} ${new URL(c.req.url).pathname}`;
  console.error(`[http] ${where} failed:`, err);
  return c.text('Internal Server Error', 500);
}
