import { busyBot } from './agent/loop.js';
import { db } from './db.js';
import { forgetEngineOptions, restartIfRunning, writeKeys } from './engine.js';
import { keyProvider, savedKeys, storeKey } from './provider-keys.js';

/** Saving or removing a model key: write it to every Hermes agent, then restart the ones that can restart. */

const RETRY_MS = 15_000;
const waiting = new Set<string>();
const restarting = new Set<string>();
let timer: NodeJS.Timeout | undefined;

/**
 * A managed agent reads its keys when it starts, so restart the running ones, waiting while they work. One restart per
 * agent at a time. If this server restarts first, startup restarts any agent whose keys are out of date.
 */
function restartWhenIdle() {
  for (const botId of [...waiting]) {
    if (busyBot(botId) || restarting.has(botId)) continue;
    waiting.delete(botId);
    restarting.add(botId);
    restartIfRunning(botId, () => busyBot(botId))
      .then((done) => { if (!done) waiting.add(botId); })
      .catch((e) => console.warn(`[keys] could not restart ${botId}: ${e?.message ?? e}`))
      .finally(() => { restarting.delete(botId); if (waiting.size) later(); });
  }
  if (waiting.size) later();
}

function later() {
  clearTimeout(timer);
  timer = setTimeout(restartWhenIdle, RETRY_MS).unref();
}

export interface Applied { bots: number; failed: number }

export function setProviderKey(id: string, key: string | null): Applied {
  const provider = keyProvider(id)!;
  const previous = savedKeys()[id] ?? null;
  storeKey(id, key);
  const changes = Object.fromEntries(provider.env.map((name) => [name, key]));
  const bots = (db.prepare("SELECT id FROM bots WHERE engine='managed'").all() as { id: string }[]).map((b) => b.id);
  let failed = 0;
  // The primary agent first: managed agents copy from it. It is never restarted from here.
  for (const botId of [null, ...bots]) {
    try {
      writeKeys(botId, changes, previous);
      if (botId) { forgetEngineOptions(botId); waiting.add(botId); }
    } catch (e: any) {
      failed++;
      console.warn(`[keys] could not update ${botId ?? 'the primary agent'}: ${e?.message ?? e}`);
    }
  }
  restartWhenIdle();
  return { bots: bots.length, failed };
}
