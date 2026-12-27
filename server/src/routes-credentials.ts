import { Hono, type Context } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import { badJson } from './lib/http-errors.js';
import { optionalJsonBody } from './lib/json-body.js';
import { audit } from './lib/telemetry.js';
import { AccessError, requireEditor } from './access.js';
import { env } from './env.js';
import { BoundaryError, deleteSpaceSecret, importSecrets, listSpaceSecrets, setSpaceSecret } from './space-secrets.js';
import { createAccessToken, deleteAccessToken, listAccessTokens, TokenError } from './access-tokens.js';

/**
 * /api/credentials: Settings → Secrets and Settings → Access tokens.
 *
 * A secret's value comes in and never goes back out. A token's value goes out once, when it is made. The audit log
 * records names and counts only. Neither is open to the public demo account, which anyone can sign in to.
 */
export const credentialsApi = new Hono<AuthVars>();
credentialsApi.use('*', requireUser);
credentialsApi.use('*', async (c, next) => {
  if (env.demoEmail && c.get('user').email.toLowerCase() === env.demoEmail) return c.json({ error: 'The demo account cannot keep secrets or access tokens.' }, 403);
  c.header('Cache-Control', 'no-store');
  await next();
});

const who = (c: Context<AuthVars>) => { const u = c.get('user'); return { ws: u.id, actor: u.actorId ?? u.id }; };

async function run(c: Context<AuthVars>, fn: () => Response | Promise<Response>): Promise<Response> {
  try { return await fn(); } catch (e) {
    if (e instanceof AccessError) return c.json({ error: e.message }, 403);
    if (e instanceof BoundaryError || e instanceof TokenError) return c.json({ error: e.message }, e.status);
    throw e;
  }
}

/** The workspace named in the query (`?space=`), or null for the general secrets. */
const place = (c: Context<AuthVars>) => c.req.query('space') || null;

credentialsApi.get('/secrets', (c) => run(c, () => c.json({ secrets: listSpaceSecrets(who(c).ws, place(c)) })));

credentialsApi.post('/secrets', (c) => run(c, async () => {
  const { ws, actor } = who(c);
  requireEditor(ws, actor, 'store a secret');
  const b = await optionalJsonBody(c);
  if (!b) return badJson(c);
  const s = setSpaceSecret(ws, place(c), b);
  audit({ userId: ws, actor: 'user', action: 'secret.set', target: place(c) ?? 'general', outcome: s.name, span: null });
  return c.json({ secret: s }, 201);
}));

credentialsApi.post('/secrets/import', (c) => run(c, async () => {
  const { ws, actor } = who(c);
  requireEditor(ws, actor, 'store a secret');
  const b = await optionalJsonBody(c);
  if (!b) return badJson(c);
  const r = importSecrets(ws, place(c), b.text);
  audit({ userId: ws, actor: 'user', action: 'secret.import', target: place(c) ?? 'general', outcome: `${r.saved.length} saved`, span: null });
  return c.json(r, 201);
}));

credentialsApi.delete('/secrets/:id', (c) => run(c, () => {
  const { ws, actor } = who(c);
  requireEditor(ws, actor, 'delete a secret');
  if (!deleteSpaceSecret(ws, place(c), c.req.param('id'))) return c.json({ error: 'Secret not found.' }, 404);
  audit({ userId: ws, actor: 'user', action: 'secret.delete', target: place(c) ?? 'general', span: null });
  return c.json({ ok: true });
}));

credentialsApi.get('/tokens', (c) => run(c, () => c.json({ tokens: listAccessTokens(who(c).actor) })));

credentialsApi.post('/tokens', (c) => run(c, async () => {
  const { ws, actor } = who(c);
  const b = await optionalJsonBody(c);
  if (!b) return badJson(c);
  if (b.scope === 'message') requireEditor(ws, actor, 'make a token that messages Bots');
  const r = createAccessToken(actor, b);
  audit({ userId: ws, actor: 'user', action: 'token.create', target: r.token.id, outcome: `${r.token.name} (${r.token.scope})`, span: null });
  return c.json(r, 201);
}));

credentialsApi.delete('/tokens/:id', (c) => run(c, () => {
  const { ws, actor } = who(c);
  if (!deleteAccessToken(actor, c.req.param('id'))) return c.json({ error: 'Token not found.' }, 404);
  audit({ userId: ws, actor: 'user', action: 'token.delete', target: c.req.param('id'), span: null });
  return c.json({ ok: true });
}));
