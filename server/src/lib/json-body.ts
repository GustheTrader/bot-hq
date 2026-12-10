import type { Context, Next } from 'hono';

/**
 * What the client's body actually was, recorded once at the edge of the app.
 *
 * A handler that reads its body with `c.req.json()` throws a SyntaxError when the bytes are not JSON, and until
 * now the app answered that with a 500 "Internal Server Error" — the app's fault, by the look of it, for a
 * request that was simply wrong.
 *
 * Working out that meaning from the error afterwards is guesswork: `SyntaxError` is thrown for plenty of other
 * reasons, and one of those raised inside a POST handler would be blamed on the client. So the middleware below
 * looks at the body first, before any handler can throw, swallow or ignore the parse failure, and remembers the
 * verdict against the request itself. `handleApiError` then asks what was observed rather than what the message
 * happens to say.
 *
 * The body is read from a clone, so the handler still gets its own copy untouched.
 */

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** True = the body parsed, false = it did not. Absent for methods and content types that carry no JSON body. */
const verdicts = new WeakMap<Request, boolean>();

export async function observeJsonBody(c: Context, next: Next) {
  const method = c.req.method.toUpperCase();
  const type = (c.req.header('content-type') ?? '').toLowerCase();
  if (BODY_METHODS.has(method) && type.includes('application/json')) {
    let valid = true;
    try {
      const text = await c.req.raw.clone().text();
      // An empty body is not a JSON mistake: routes that accept no body keep working, and the ones that need one
      // answer for themselves (see the /bots handlers).
      if (text.trim() !== '') JSON.parse(text);
    } catch {
      valid = false;
    }
    verdicts.set(c.req.raw, valid);
  }
  await next();
}

/** True only when this request carried a body that is not JSON. */
export function bodyWasMalformed(c: Context): boolean {
  return verdicts.get(c.req.raw) === false;
}
