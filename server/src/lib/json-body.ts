import type { Context, Next } from 'hono';

/**
 * What the client's body actually was, decided once at the edge of the app, before any handler runs.
 *
 * A handler that reads its body with `c.req.json()` throws a SyntaxError when the bytes are not JSON. Some
 * handlers turn that into a 400 themselves; most let it escape as a 500 "Internal Server Error"; a few read the
 * body with `.catch(() => null)` and carry on with `{}`, so a body with a typo in it can save nothing and
 * answer 200. Working it out afterwards, from the error, is guesswork: `SyntaxError` is raised for plenty of
 * other reasons and one of those inside a POST would be blamed on the client.
 *
 * So this middleware reads the body from a clone — the handler still gets its own copy — records the verdict
 * against the request, and answers 400 when the body did not parse. An empty body cannot be refused here (some
 * routes accept none), so for one `c.req.json()` throws `EmptyJsonBody`, which `handleApiError` answers with a
 * 400: only that error, so a SyntaxError a handler raises for its own reasons stays a 500.
 *
 * Three limits keep it cheap: only POST/PUT/PATCH/DELETE with a JSON media type (`application/json` or
 * `application/*+json`), at most MAX_OBSERVED_BYTES read from the stream, and no reading at all for endpoints
 * that speak a protocol whose error shape is its own.
 */

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MAX_OBSERVED_BYTES = 256 * 1024;

/**
 * Endpoints that answer a bad body in a shape of their own: JSON-RPC (`/mcp/<bot>` → -32700) and the two model
 * proxies, whose clients expect `{error:{message}}`. Their own 400 is the right answer, not ours.
 */
const OWNS_PARSING = ['/api/free-llm/', '/api/hq-router/'];

export type BodyVerdict = 'ok' | 'bad' | 'empty';

/** What `c.req.json()` throws for a JSON request with an empty body: the client sent nothing to parse. */
export class EmptyJsonBody extends SyntaxError {
  constructor() { super('The request body is empty.'); this.name = 'EmptyJsonBody'; }
}

/**
 * `application/json`, `application/json; charset=utf-8`, `application/merge-patch+json` — yes.
 * `text/plain`, `foo+json`, `text/x+json` — no: the structured-syntax suffix counts only under `application/`.
 */
const isJsonType = (header: string) => {
  const type = header.split(';')[0].trim().toLowerCase();
  return type === 'application/json' || /^application\/[a-z0-9!#$&^_.-]+\+json$/.test(type);
};

/** The body as text, or null when it is larger than we are willing to read: then it is left to the route. */
async function readCapped(stream: ReadableStream<Uint8Array> | null, max: number): Promise<string | null> {
  if (!stream) return '';
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > max) {
        // Cancel, not just release: the clone shares the stream with the handler's copy, and an abandoned branch
        // would keep queuing every byte still to come, the very buffering the cap is here to prevent. Not awaited:
        // a tee branch's cancel settles only once the other branch (the handler's, still unread) ends too, but
        // the branch stops receiving bytes at once.
        reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

const judge = (text: string): BodyVerdict => {
  if (text.trim() === '') return 'empty';
  try {
    JSON.parse(text);
    return 'ok';
  } catch {
    return 'bad';
  }
};

export async function observeJsonBody(c: Context, next: Next) {
  const path = new URL(c.req.url).pathname;
  // Only Bot HQ's own API: a proxied app (/buildflow, /field, a code-app host) or the a2ui socket gets its
  // request exactly as sent. The model proxies under /api answer their own bad bodies.
  if (!path.startsWith('/api/') || OWNS_PARSING.some((p) => path.startsWith(p))) return next();
  if (!BODY_METHODS.has(c.req.method.toUpperCase()) || !isJsonType(c.req.header('content-type') ?? '')) {
    return next();
  }
  const text = await readCapped(c.req.raw.clone().body, MAX_OBSERVED_BYTES);
  if (text === null) return next(); // too big to judge; the route reads it exactly as before
  const verdict = judge(text);
  if (verdict === 'bad') return c.json({ error: 'The request body is not valid JSON.' }, 400);
  if (verdict === 'empty') {
    // Marked, so the error handler can tell this parse from any other SyntaxError. A route that accepts no body
    // still can: `c.req.json().catch(...)` and routes that never parse are unaffected.
    c.req.json = (() => Promise.reject(new EmptyJsonBody())) as typeof c.req.json;
  }
  return next();
}

/**
 * The body of a route whose fields are all optional: `{}` for an empty body, `null` for one that is not JSON
 * (answer 400). For bodies of any size: past the edge's cap the edge has not judged it, so this does.
 */
export async function optionalJsonBody(c: Context): Promise<Record<string, unknown> | null> {
  const text = await c.req.text();
  if (text.trim() === '') return {};
  try {
    return (JSON.parse(text) ?? {}) as Record<string, unknown>;
  } catch {
    return null;
  }
}
