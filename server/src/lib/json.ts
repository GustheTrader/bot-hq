import type { Context } from 'hono';
import type { AuthVars } from './auth.js';

/**
 * The request's JSON body when it is an object, or null when there is no body, it does not parse, or it is an
 * array or `null`. Reading `c.req.json()` directly throws out of the handler, which Hono answers with a 500 —
 * a client that sent an empty or malformed body should be told the body is wrong instead.
 */
export async function jsonObject(c: Context<AuthVars>): Promise<any> {
  try {
    const v = await c.req.json();
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}
