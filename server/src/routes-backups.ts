import { Hono, type Context } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import { badJson } from './lib/http-errors.js';
import { bodyWasMalformed } from './lib/json-body.js';
import { BackupError, cancelConnect, connect, disconnect, runBackup, saveConfig, status } from './github-backup.js';

/**
 * /api/backups: the workspace owner's GitHub backups (Settings → Backups). Everything here is the owner's own:
 * their GitHub sign-in, their private repo, their schedule.
 */
export const backupsApi = new Hono<AuthVars>();
backupsApi.use('*', requireUser);
// The backups are the workspace owner's: their GitHub account, repo and schedule. Members (who act inside the
// owner's workspace) can't see or change them, the same as the Macro sign-in.
backupsApi.use('*', async (c, next) => {
  const u = c.get('user');
  if (u.actorId && u.actorId !== u.id) return c.json({ error: 'Only the workspace owner manages backups.' }, 403);
  await next();
});

const guard = async (c: Context<AuthVars>, fn: () => Promise<Response>) => {
  try { return await fn(); } catch (e) {
    if (e instanceof BackupError) return c.json({ error: e.message }, e.status);
    return c.json({ error: e instanceof Error ? e.message : 'Something went wrong' }, 500);
  }
};

backupsApi.get('/', (c) => guard(c, async () => c.json(await status(c.get('user').id))));

backupsApi.put('/', (c) => guard(c, async () => {
  // Read as null before, so a body with a typo in it saved "no changes" and answered 200.
  if (bodyWasMalformed(c)) return badJson(c);
  const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  saveConfig(c.get('user').id, b);
  return c.json(await status(c.get('user').id));
}));

/** Connect GitHub: starts the device sign-in and returns the code to type at github.com/login/device. */
backupsApi.post('/connect', (c) => guard(c, async () => c.json(await connect(c.get('user').id))));
backupsApi.delete('/connect', (c) => guard(c, async () => { cancelConnect(c.get('user').id); return c.json({ ok: true }); }));
/** Disconnect: signs this person's GitHub out of Bot HQ and turns the schedule off. The repo on GitHub stays. */
backupsApi.post('/disconnect', (c) => guard(c, async () => { await disconnect(c.get('user').id); return c.json(await status(c.get('user').id)); }));

/** Back up now. Runs in the background; the status shows `running` and then the result. */
backupsApi.post('/run', (c) => guard(c, async () => {
  const userId = c.get('user').id;
  const s = await status(userId);
  if (!s.connected) throw new BackupError('Connect GitHub first.', 409);
  if (s.running) throw new BackupError('A backup is already running.', 409);
  runBackup(userId).catch(() => { /* the result is in the status */ });
  return c.json({ ...s, running: true }, 202);
}));
