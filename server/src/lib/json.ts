import type { Context } from 'hono';
import type { AuthVars } from './auth.js';

/**
 * The request's JSON body, or null when there is no body, it does not parse, or it is an array or `null`.
 *
 * The app's edge (`lib/json-body.ts`) already refuses an unparseable body — but only when the request declares
 * a JSON media type. A body sent as `text/plain`, or as curl's default `application/x-www-form-urlencoded`,
 * reaches the handler unjudged, and reading `c.req.json()` there throws out of the handler as a 500.
 */
export async function jsonObject<T = any>(c: Context<AuthVars>): Promise<T | null> {
  try {
    const v = await c.req.json();
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as T) : null;
  } catch {
    return null;
  }
}
