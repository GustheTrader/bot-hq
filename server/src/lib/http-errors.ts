import type { Context } from 'hono';
import { bodyWasMalformed } from './json-body.js';

/**
 * The catch-all for a request the router could not finish, and the one place a malformed JSON body becomes a 400.
 *
 * A handler that reads its body with `c.req.json()` throws a SyntaxError when the client sent something that is
 * not JSON, and that used to leave the client with a 500 "Internal Server Error" — the app's fault, by the look
 * of it, for a request that was simply wrong. POST/PATCH /bots answer this by hand (see routes.ts); every other
 * route that parses a body now gets the same 400 from here instead of a 500.
 *
 * The question is not what the error says but what the request carried: `observeJsonBody` reads the body first
 * (see lib/json-body.ts), so a SyntaxError raised for any other reason inside a handler stays a 500.
 */

export const badJson = (c: Context) => c.json({ error: 'The request body is not valid JSON.' }, 400);

export function handleApiError(err: Error, c: Context) {
  if (err instanceof SyntaxError && bodyWasMalformed(c)) return badJson(c);
  const where = `${c.req.method.toUpperCase()} ${new URL(c.req.url).pathname}`;
  console.error(`[http] ${where} failed:`, err);
  return c.text('Internal Server Error', 500);
}
