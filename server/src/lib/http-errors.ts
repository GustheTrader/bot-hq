import type { Context } from 'hono';

/**
 * The catch-all for a request the router could not finish.
 *
 * A handler that reads its body with `c.req.json()` throws a SyntaxError when the client sent something that is
 * not JSON, and that used to leave the client with a 500 "Internal Server Error" — the app's fault, by the look
 * of it, for a request that was simply wrong. POST/PATCH /bots answer this by hand (see routes.ts); every other
 * route that parses a body now gets the same 400 from here instead of a 500.
 *
 * Anything else keeps Hono's own answer, a plain 500, so a real fault is neither hidden nor reported as a 4xx.
 */

/** True for the SyntaxError a JSON body parse raises — and only for a request that could have carried a body. */
export function isBadJsonBody(err: unknown, method: string): boolean {
  if (!(err instanceof SyntaxError)) return false;
  if (method === 'GET' || method === 'HEAD') return false;
  // JSON.parse's own messages ("Unexpected token < in JSON at position 0", "Unexpected end of JSON input"),
  // not a SyntaxError raised by something else in the handler.
  return /JSON/i.test(err.message);
}

export function handleApiError(err: Error, c: Context) {
  const method = c.req.method.toUpperCase();
  if (isBadJsonBody(err, method)) {
    return c.json({ error: 'The request body is not valid JSON.' }, 400);
  }
  const where = `${method} ${new URL(c.req.url).pathname}`;
  console.error(`[http] ${where} failed:`, err);
  return c.text('Internal Server Error', 500);
}
