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
 * against the request, and answers 400 when the body did not parse. `handleApiError` asks the same verdict for
 * the one case that cannot be answered here: an empty body, which some routes accept and some parse.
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

const verdicts = new WeakMap<Request, BodyVerdict>();

/** `application/json`, `application/json; charset=utf-8`, `application/merge-patch+json` — yes. `text/plain` — no. */
const isJsonType = (header: string) => {
  const type = header.split(';')[0].trim().toLowerCase();
  return type === 'application/json' || type.endsWith('+json');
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
      if (size > max) return null;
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
  verdicts.set(c.req.raw, verdict);
  if (verdict === 'bad') return c.json({ error: 'The request body is not valid JSON.' }, 400);
  return next();
}

/** 'bad' or 'empty' when this request carried a JSON body that did not parse, null otherwise. */
export function bodyProblem(c: Context): BodyVerdict | null {
  const v = verdicts.get(c.req.raw);
  return v === 'bad' || v === 'empty' ? v : null;
}
