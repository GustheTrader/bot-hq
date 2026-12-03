import fs from 'node:fs';
import path from 'node:path';
import { accountDir } from './account-github.js';
import { ownsComputer } from './computer-owner.js';
import { cleanKey, decidedEnv, keyProvider, savedKeys } from './provider-keys.js';

/**
 * Model API keys of an account that does not own the computer (Settings → Subscriptions → Your API keys), for its
 * own Bots' harnesses: Claude Code and Codex without a subscription sign-in, Pi, OpenCode and the DeepSeek Harness.
 * Kept in one private file beside the account's sign-ins, handed to its harness processes as environment variables,
 * and never sent back to a browser or a log. The owner's keys are the computer's (provider-keys.ts).
 */

/** The providers an account may bring a key for: the ones the harnesses read from their environment. */
export const ACCOUNT_KEY_PROVIDERS = ['anthropic', 'openai', 'gemini', 'xai', 'openrouter', 'deepseek'] as const;
export type AccountKeyProvider = (typeof ACCOUNT_KEY_PROVIDERS)[number];
export const isAccountKeyProvider = (v: unknown): v is AccountKeyProvider => ACCOUNT_KEY_PROVIDERS.includes(v as AccountKeyProvider);

const file = (userId: string) => path.join(accountDir(userId), 'models', 'keys.json');

/** The account's saved keys, by provider. Unreadable or missing reads as none. */
export function accountKeys(userId: string): Partial<Record<AccountKeyProvider, string>> {
  try {
    const v = JSON.parse(fs.readFileSync(file(userId), 'utf8'));
    return Object.fromEntries(Object.entries(v ?? {}).filter(([id, k]) => isAccountKeyProvider(id) && typeof k === 'string' && k)) as Partial<Record<AccountKeyProvider, string>>;
  } catch { return {}; }
}

const listeners: ((userId: string) => void)[] = [];
/** Called after an account's key is saved or removed (harness.ts restarts its harness processes at their next turn). */
export function onAccountKeyChange(fn: (userId: string) => void) { listeners.push(fn); }

/** Saves (a string, checked by cleanKey) or removes (null) one key of the account. */
export function setAccountKey(userId: string, id: AccountKeyProvider, key: string | null) {
  const all = accountKeys(userId);
  if (key === null) delete all[id];
  else all[id] = cleanKey(key);
  const f = file(userId);
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  const tmp = `${f}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, f);
  for (const fn of listeners) { try { fn(userId); } catch { /* one listener's failure is its own */ } }
}

/** What Settings shows: which providers have a key saved, never the key. */
export function accountKeyList(userId: string) {
  const saved = accountKeys(userId);
  return ACCOUNT_KEY_PROVIDERS.map((id) => {
    const p = keyProvider(id)!;
    return { id, name: p.name, keyUrl: p.keyUrl, note: USES[id], saved: !!saved[id] };
  });
}

/** What each key opens, as Settings says it to an account. */
const USES: Record<AccountKeyProvider, string> = {
  anthropic: 'Claude models on Pi and OpenCode, and Claude Code without a Claude sign-in. Billed to the key.',
  openai: 'GPT models on Pi and OpenCode, and Codex without a ChatGPT sign-in. Billed to the key.',
  gemini: 'Gemini models on Pi and OpenCode.',
  xai: 'Grok models on Pi and OpenCode.',
  openrouter: 'Many labs through one key, on Pi, OpenCode and the DeepSeek Harness.',
  deepseek: 'DeepSeek models on the DeepSeek Harness, Pi and OpenCode.',
};

/**
 * The keys a bot's harness process gets, as environment variables: for `account` (an account that does not own the
 * computer) its own keys; for the owner (null), the computer's saved keys over the server's own environment.
 * A subscription comes first: Claude Code and Codex get no Anthropic or OpenAI key when that sign-in is there, so use
 * is not billed to a key by surprise. The owner's Claude Code and Codex keep their sign-ins and get no keys at all.
 */
export function harnessKeyEnv(account: string | null, harness: string, subscribed: { claude: boolean; codex: boolean }): Record<string, string> {
  const ids: string[] = [...ACCOUNT_KEY_PROVIDERS];
  const out: Record<string, string> = {};
  if (account) {
    const keys = accountKeys(account);
    for (const id of ids) { const k = keys[id as AccountKeyProvider]; if (k) for (const name of keyProvider(id)!.env) out[name] = k; }
  } else {
    if (harness === 'claude-code' || harness === 'codex') return {};
    const saved = savedKeys(), decided = decidedEnv();
    for (const id of ids) {
      for (const name of keyProvider(id)!.env) {
        const v = saved[id] ?? (decided.has(name) ? undefined : process.env[name]);
        if (v) out[name] = v;
      }
    }
  }
  if (harness === 'claude-code') { for (const [k] of Object.entries(out)) if (k !== 'ANTHROPIC_API_KEY' || subscribed.claude) delete out[k]; }
  if (harness === 'codex') { for (const [k] of Object.entries(out)) if (k !== 'OPENAI_API_KEY' || subscribed.codex) delete out[k]; }
  return out;
}

/** Every variable a harness key could be in: a harness process starts without all of them, then gets harnessKeyEnv's. */
export const HARNESS_KEY_VARS = [...new Set(ACCOUNT_KEY_PROVIDERS.flatMap((id) => keyProvider(id)!.env))];

/** Whether the account `userId` (or, for the owner, the computer) has a key for `id`. */
export function hasKey(userId: string, id: AccountKeyProvider): boolean {
  if (!ownsComputer(userId)) return !!accountKeys(userId)[id];
  return !!savedKeys()[id] || keyProvider(id)!.env.some((n) => !decidedEnv().has(n) && !!process.env[n]);
}
