import { db, now } from './db.js';
import { env } from './env.js';
import { agent37, Agent37Error, isInstanceId, type Agent37Instance } from './agent37.js';
import { ownsComputer } from './computer-owner.js';
import { workspaceOf } from './team-members.js';

/**
 * Per-account boxes (COMPUTER_PROVIDER=agent37). Every account, one per client, works on a sandbox of its own, so one
 * client's Library never sits on another client's disk. The sandboxes are this server's: they live in the operator's
 * Agent37 workspace under the operator's key, and a client never sees Agent37's name, its addresses or its settings
 * (the CLIENT_* wording below); to them it is simply their workspace's computer.
 *
 * Which box an account uses:
 *   1. the one assigned to it (computers.box_id): created here or assigned by the computer's owner;
 *   2. the computer's owner (and the team members working in its workspace, whose sessions carry its id):
 *      AGENT37_COMPUTER_ID, the box this server used before boxes were per account;
 *   3. otherwise, with AGENT37_PROVISION=1, a new one created the first time the account needs it.
 * Nothing here ever deletes a box: a client's files are not ours to throw away (a box is removed in Agent37 by hand).
 * One box never serves two accounts (checked here and by a unique index on computers.box_id).
 *
 * Orgo and the local computer stay one machine for everybody (screens are leased per bot there): only Agent37 boxes
 * are per account.
 */

/** What a client reads. Never names the provider or a setting. */
export const CLIENT_NO_BOX = 'Your workspace computer is not set up yet. Ask your administrator to set it up.';
export const CLIENT_BOX_FAILED = 'Your workspace computer could not be set up just now. Try again in a minute.';
export const CLIENT_NOT_ANSWERING = 'Your workspace computer is not answering just now. Try again in a minute.';

/** An error whose message is written for the client and may be shown as it is. */
export class ClientBoxError extends Error {
  status = 409;
}

/** There is no box for this account (yet). */
export class NoBoxError extends ClientBoxError {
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

/** Records the account's box. The status starts over, so nothing shown belongs to the box it had before. */
function saveBox(userId: string, id: string | null) {
  const status = id ? 'starting' : 'absent';
  db.prepare('INSERT INTO computers(user_id,orgo_id,box_id,status,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET box_id=excluded.box_id, orgo_id=excluded.orgo_id, status=excluded.status, error=NULL, updated_at=excluded.updated_at')
    .run(userId, id, id, status, now());
}

/** The account that already uses this box, if another one does (AGENT37_COMPUTER_ID counts as the owner's). */
function usedBy(id: string, except: string): string | null {
  const row = db.prepare('SELECT user_id FROM computers WHERE box_id=? AND user_id<>?').get(id, except) as { user_id: string } | undefined;
  if (row) return row.user_id;
  if (id === env.agent37ComputerId && !ownsComputer(except)) return 'the computer owner';
  return null;
}

const creating = new Map<string, Promise<string>>();

/** True while a box is being created for this account. */
export const isCreating = (userId: string) => creating.has(userId);

/** The instances in our workspace that were made for this account and are not anybody's box yet. */
async function orphansOf(userId: string): Promise<Agent37Instance[]> {
  const all = await agent37.listInstances();
  return all.filter((i) => i.metadata?.bothq_user === userId && isInstanceId(i.id) && i.status !== 'deleting' && i.status !== 'deleted' && !usedBy(i.id, userId));
}

/**
 * Create a box for this account in the operator's Agent37 workspace and assign it. One at a time per account.
 * A box made earlier for this account whose answer never arrived (a timeout) is taken instead of making another,
 * and a box the owner assigned meanwhile wins over the new one.
 */
export function provisionBox(userId: string): Promise<string> {
  const running = creating.get(userId);
  if (running) return running;
  const p = (async () => {
    const already = assignedBox(userId);
    if (already) return already;
    const left = await orphansOf(userId).catch((e) => {
      console.warn(`[boxes] could not list instances before creating one for ${userId}: ${e?.message ?? e}`);
      return [];
    });
    let id: string;
    if (left.length) {
      id = left[0].id;
      console.log(`[boxes] found box ${id} already made for ${userId}; using it instead of creating another`);
    } else {
      const idle = env.agent37IdleSeconds;
      const i = await agent37.createInstance({
        template: env.agent37Template,
        name: `bothq-${userId}`.slice(0, 63),
        metadata: { bothq_user: userId },
        ...(idle > 0 ? { auto_sleep: true, idle_timeout_seconds: Math.min(Math.max(idle, 300), 86_400) } : { auto_sleep: false }),
      });
      if (!i?.id || !isInstanceId(i.id)) throw new Error(`Agent37 created no usable instance id (${JSON.stringify(i?.id)})`);
      id = i.id;
      console.log(`[boxes] created box ${id} for ${userId} (${env.agent37Template})`);
    }
    // Checked again after the await, and saved in the same synchronous step, so nothing can slip in between.
    const meanwhile = assignedBox(userId);
    if (meanwhile) {
      console.warn(`[boxes] ${userId} was given box ${meanwhile} while ${id} was being made; ${id} is left unused in Agent37`);
      return meanwhile;
    }
    if (usedBy(id, userId)) throw new Error(`box ${id} became another account's while it was being made`);
    saveBox(userId, id);
    return id;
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
 * Why the owner may not give this account a box of its own, or null. Team members work in their workspace owner's
 * box, so a box of their own would never be used; the computer's owner uses AGENT37_COMPUTER_ID when it is set.
 */
function cannotHaveOwnBox(userId: string): string | null {
  if (workspaceOf(db, userId) !== userId) return 'that account is a member of another workspace and works on its box';
  if (env.agent37ComputerId && ownsComputer(userId)) return 'the computer owner uses AGENT37_COMPUTER_ID; change that setting instead';
  return null;
}

/** Checks for the owner's routes: the account exists and may have a box of its own. */
export function checkBoxAccount(userId: string): void {
  if (!db.prepare('SELECT 1 FROM users WHERE id=?').get(userId)) throw new BoxAssignError('no such account', 404);
  const why = cannotHaveOwnBox(userId);
  if (why) throw new BoxAssignError(why, 409);
}

/**
 * The owner assigns an existing Agent37 instance to an account, or clears it (null). The instance must exist under
 * this server's key and must not already be another account's.
 */
export async function assignBox(userId: string, id: string | null): Promise<void> {
  if (id === null) {
    if (!db.prepare('SELECT 1 FROM users WHERE id=?').get(userId)) throw new BoxAssignError('no such account', 404);
    saveBox(userId, null);
    return;
  }
  checkBoxAccount(userId);
  if (!isInstanceId(id)) throw new BoxAssignError('not an Agent37 instance id (lowercase letters and digits)');
  const taken = () => { const other = usedBy(id, userId); if (other) throw new BoxAssignError(`that box is already used by ${other}; one box per account`, 409); };
  taken();
  try {
    await agent37.getInstance(id);
  } catch (e) {
    if (e instanceof Agent37Error && e.status === 404) throw new BoxAssignError('no instance with that id under this server\'s Agent37 key');
    throw e;
  }
  // Another assignment may have finished during the lookup: check again in the same synchronous step as the save.
  taken();
  saveBox(userId, id);
}

/** Every account with the box it uses, for the owner. Team members are listed with their workspace's box. */
export function listBoxes(): { userId: string; email: string; name: string; boxId: string | null; source: 'assigned' | 'server' | 'workspace' | null }[] {
  return (db.prepare('SELECT id, email, name FROM users ORDER BY created_at').all() as any[]).map((u) => {
    const ws = workspaceOf(db, u.id);
    if (ws !== u.id) return { userId: u.id, email: u.email, name: u.name, boxId: boxIdFor(ws), source: 'workspace' as const };
    return { userId: u.id, email: u.email, name: u.name, boxId: boxIdFor(u.id), source: boxSource(u.id) };
  });
}

/**
 * What a client reads when a box call failed. On Agent37 the full error (which names Agent37, its endpoints or its
 * settings) goes to the operator's log and the client gets plain words; Orgo and local errors pass through as before.
 */
export function clientBoxError(e: unknown, what = 'that'): string {
  if (e instanceof ClientBoxError) return e.message;
  const msg = String((e as any)?.message ?? e);
  if (!perAccountBoxes()) return msg.slice(0, 300);
  console.warn(`[boxes] ${msg}`);
  return `Your workspace computer could not do ${what} just now. Try again in a minute.`;
}
