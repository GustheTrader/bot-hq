/**
 * A short pause after a failure, per key, so a broken upstream is not retried on every turn.
 *
 * The Grok Bot bridge and the Composio tool router both sit in front of services that fail as a whole (a revoked
 * key answers 401 for everyone, every time). Without a pause each turn pays the round trip again and writes the
 * same warning, which is how the server log ends up with dozens of identical lines.
 */
export interface FailurePause {
  /** True while the key is still inside its pause window. An expired key is forgotten as it is read. */
  blocked(key: string, at?: number): boolean;
  /** Start (or restart) the key's pause window. */
  failed(key: string, at?: number): void;
  /** The call worked: stop pausing that key. */
  ok(key: string): void;
  /** Forget every key (tests, and a config change). */
  clear(): void;
}

export function makeFailurePause(waitMs: number): FailurePause {
  const until = new Map<string, number>();
  return {
    blocked: (key, at = Date.now()) => {
      const end = until.get(key);
      if (end === undefined) return false;
      if (end > at) return true;
      // Expired: drop it now, so an account that never works again does not sit in this process-wide map forever.
      until.delete(key);
      return false;
    },
    failed: (key, at = Date.now()) => { until.set(key, at + waitMs); },
    ok: (key) => { until.delete(key); },
    clear: () => until.clear(),
  };
}
