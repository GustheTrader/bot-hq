import { db, now } from './db.js';
import { env } from './env.js';
import { agent37, Agent37Error, isInstanceId } from './agent37.js';
import { ownsComputer } from './computer-owner.js';

/**
 * Per-account boxes (COMPUTER_PROVIDER=agent37). Every account, one per client, works on a sandbox of its own, so one
 * client's Library never sits on another client's disk. The sandboxes are this server's: they live in the operator's
 * Agent37 workspace under the operator's key, and a client never sees Agent37's name, its addresses or its settings
 * (CLIENT_* messages below); to them it is simply their workspace's computer.
 *
 * Which box an account uses:
 *   1. the one assigned to it (computers.box_id): created here or assigned by the computer's owner;
 *   2. the computer's owner (and the team members working in its workspace, whose sessions carry its id):
 *      AGENT37_COMPUTER_ID, the box this server used before boxes were per account;
 *   3. otherwise, with AGENT37_PROVISION=1, a new one created the first time the account needs it.
 * Nothing here ever deletes a box: a client's files are not ours to throw away (a box is removed in Agent37 by hand).
 *
 * Orgo and the local computer stay one machine for everybody (screens are leased per bot there): only Agent37 boxes
 * are per account.
 */

/** What a client reads when there is no box for them. Never names the provider or a setting. */
export const CLIENT_NO_BOX = 'Your workspace computer is not set up yet. Ask your administrator to set it up.';
export const CLIENT_BOX_FAILED = 'Your workspace computer could not be set up just now. Try again in a minute.';

export class NoBoxError extends Error {
  status = 409;
  constructor(message = CLIENT_NO_BOX) { super(message); }
}

export class BoxAssignError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export const perAccountBoxes = () => env.computerProvider === 'agent37';

/** The box assigned to this account, if any. */
export function assignedBox(userId: string): string | null {
  return (db.prepare('SELECT box_id FROM computers WHERE user_id=?').get(userId) as { box_id: string | null } | undefined)?.box_id ?? null;
}

/** The box this account uses now, without creating one. */
export function boxIdFor(userId: string): string | null {
  const own = assignedBox(userId);
  if (own) return own;
  if (env.agent37ComputerId && ownsComputer(userId)) return env.agent37ComputerId;
  return null;
}

/** Where an account's box came from, for the owner's list. */
export function boxSource(userId: string): 'assigned' | 'server' | null {
  if (assignedBox(userId)) return 'assigned';
  return boxIdFor(userId) ? 'server' : null;
}

function saveBox(userId: string, id: string | null) {
  db.prepare("INSERT INTO computers(user_id,orgo_id,box_id,status,updated_at) VALUES (?,?,?,'starting',?) ON CONFLICT(user_id) DO UPDATE SET box_id=excluded.box_id, orgo_id=excluded.orgo_id, error=NULL, updated_at=excluded.updated_at")
    .run(userId, id, id, now());
}

/** The account that already uses this box, if another one does (AGENT37_COMPUTER_ID counts as the owner's). */
function usedBy(id: string, except: string): string | null {
  const row = db.prepare('SELECT user_id FROM computers WHERE box_id=? AND user_id<>?').get(id, except) as { user_id: string } | undefined;
  if (row) return row.user_id;
  if (id === env.agent37ComputerId && !ownsComputer(except)) return 'the computer owner';
  return null;
}

const creating = new Map<string, Promise<string>>();

/** Create a box for this account in the operator's Agent37 workspace and assign it. One at a time per account. */
export function provisionBox(userId: string): Promise<string> {
  const running = creating.get(userId);
  if (running) return running;
  const p = (async () => {
    const already = assignedBox(userId);
    if (already) return already;
    const idle = env.agent37IdleSeconds;
    const i = await agent37.createInstance({
      template: env.agent37Template,
      name: `bothq-${userId}`.slice(0, 63),
      metadata: { bothq_user: userId },
      ...(idle > 0 ? { auto_sleep: true, idle_timeout_seconds: Math.min(Math.max(idle, 300), 86_400) } : { auto_sleep: false }),
    });
    if (!i?.id || !isInstanceId(i.id)) throw new Error(`Agent37 created no usable instance id (${JSON.stringify(i?.id)})`);
    saveBox(userId, i.id);
    console.log(`[boxes] created box ${i.id} for ${userId} (${env.agent37Template})`);
    return i.id;
  })().finally(() => creating.delete(userId));
  creating.set(userId, p);
  return p;
}

/**
 * The account's box, created first when AGENT37_PROVISION allows it. Throws NoBoxError (client wording) when there
 * is none and none may be made; a failed creation is logged in full and reported to the client without details.
 */
export async function ensureBoxId(userId: string): Promise<string> {
  const id = boxIdFor(userId);
  if (id) return id;
  if (!env.agent37Provision) throw new NoBoxError();
  try {
    return await provisionBox(userId);
  } catch (e: any) {
    console.warn(`[boxes] could not create a box for ${userId}: ${e?.message ?? e}`);
    throw new NoBoxError(CLIENT_BOX_FAILED);
  }
}

/**
 * The owner assigns an existing Agent37 instance to an account, or clears it (null). The instance must exist under
 * this server's key and must not already be another account's.
 */
export async function assignBox(userId: string, id: string | null): Promise<void> {
  if (!db.prepare('SELECT 1 FROM users WHERE id=?').get(userId)) throw new BoxAssignError('no such account', 404);
  if (id === null) { saveBox(userId, null); return; }
  if (!isInstanceId(id)) throw new BoxAssignError('not an Agent37 instance id (lowercase letters and digits)');
  const other = usedBy(id, userId);
  if (other) throw new BoxAssignError(`that box is already used by ${other}; one box per account`, 409);
  try {
    await agent37.getInstance(id);
  } catch (e) {
    if (e instanceof Agent37Error && e.status === 404) throw new BoxAssignError('no instance with that id under this server\'s Agent37 key');
    throw e;
  }
  saveBox(userId, id);
}

/** Every account with the box it uses, for the owner. */
export function listBoxes(): { userId: string; email: string; name: string; boxId: string | null; source: 'assigned' | 'server' | null }[] {
  return (db.prepare('SELECT id, email, name FROM users ORDER BY created_at').all() as any[])
    .map((u) => ({ userId: u.id, email: u.email, name: u.name, boxId: boxIdFor(u.id), source: boxSource(u.id) }));
}

/**
 * What a client reads when a box call failed. On Agent37 the full error (which names Agent37, its endpoints or its
 * settings) goes to the operator's log and the client gets plain words; Orgo and local errors pass through as before.
 */
export function clientBoxError(e: unknown, what = 'that'): string {
  if (e instanceof NoBoxError) return e.message;
  const msg = String((e as any)?.message ?? e);
  if (!perAccountBoxes()) return msg.slice(0, 300);
  console.warn(`[boxes] ${msg}`);
  return `Your workspace computer could not do ${what} just now. Try again in a minute.`;
}
