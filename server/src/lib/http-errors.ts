import type { Context } from 'hono';
import { bodyProblem } from './json-body.js';

/**
 * The catch-all for a request the router could not finish.
 *
 * A body that did not parse is answered in `observeJsonBody` before any handler sees it, so what is left here
 * is the empty body: routes that accept no body must keep working, so it cannot be refused up front, yet a
 * route that does parse it raises SyntaxError and the client should hear "empty" rather than a 500.
 */

export function handleApiError(err: Error, c: Context) {
  if (err instanceof SyntaxError) {
    const problem = bodyProblem(c);
    if (problem === 'bad') return c.json({ error: 'The request body is not valid JSON.' }, 400);
    if (problem === 'empty') return c.json({ error: 'The request body is empty.' }, 400);
  }
  const where = `${c.req.method.toUpperCase()} ${new URL(c.req.url).pathname}`;
  console.error(`[http] ${where} failed:`, err);
  return c.text('Internal Server Error', 500);
}
