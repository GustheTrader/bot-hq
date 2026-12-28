import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { primaryProviderAuth } from './engine.js';
import { env } from './env.js';
import { computerOllamaKey } from './provider-keys.js';
import type { Subscription } from './types.js';
import { claims, planName } from './plan-names.js';

/**
 * Which model subscriptions the bots' computer is signed in to, and on which plan. Read from the
 * sign-in files the harnesses keep on that computer. Only plan facts leave this module: never a token.
 */

const home = os.homedir();
const readJson = (file: string): any => { try { return JSON.parse(fs.readFileSync(path.isAbsolute(file) ? file : path.join(home, file), 'utf8')); } catch { return null; } };

/** Pi's own folder: PI_CODING_AGENT_DIR when set, else ~/.pi/agent. */
const piDir = () => process.env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent');

/** The Hermes provider ids each Subscriptions row stands for: hiding any one of them hides the row. */
const ROW_PROVIDERS: Record<string, string[]> = {
  openai: ['openai', 'openai-codex'],
  anthropic: ['anthropic'],
  xai: ['xai', 'xai-oauth'],
  'ollama-cloud': ['ollama-cloud'],
};

export async function listSubscriptions(): Promise<Subscription[]> {
  const auth = await primaryProviderAuth();
  // Hermes here is the main agent; null when it does not answer, so its rows read "could not tell", not "signed out".
  const hermes = (id: string) => (auth ? !!auth[id] : null);

  // ChatGPT: the Codex CLI keeps an id_token whose claims carry the plan and when it runs out.
  const codex = readJson('.codex/auth.json');
  const openaiClaims = claims(codex?.tokens?.id_token)?.['https://api.openai.com/auth'] ?? {};
  const codexSignedIn = !!codex?.tokens?.access_token;

  // Claude: Claude Code stores the plan beside its tokens.
  const claude = readJson('.claude/.credentials.json')?.claudeAiOauth ?? null;
  const claudeCodeSignedIn = !!claude?.accessToken;

  // Pi keeps one entry per provider it has a key or login for.
  const pi = readJson(path.join(piDir(), 'auth.json')) ?? {};
  // The computer's Ollama key is what Bot HQ hands every harness that can call Ollama.
  const ollamaReady = !!computerOllamaKey();

  const rows: Subscription[] = [
    {
      id: 'openai',
      name: 'ChatGPT',
      plan: planName(openaiClaims.chatgpt_plan_type),
      renews: typeof openaiClaims.chatgpt_subscription_active_until === 'string' ? openaiClaims.chatgpt_subscription_active_until : null,
      kind: 'subscription',
      harnesses: [
        { name: 'Codex', signedIn: codexSignedIn },
        { name: 'Hermes', signedIn: hermes('openai-codex') },
      ],
    },
    {
      id: 'anthropic',
      name: 'Claude',
      plan: planName(claude?.subscriptionType),
      renews: null,
      kind: 'subscription',
      harnesses: [
        { name: 'Claude Code', signedIn: claudeCodeSignedIn },
        { name: 'Hermes', signedIn: hermes('anthropic') },
      ],
    },
    {
      id: 'xai',
      name: 'Grok',
      plan: null,
      renews: null,
      kind: auth && !auth['xai-oauth'] && auth.xai ? 'api_key' : 'subscription',
      harnesses: [{ name: 'Hermes', signedIn: auth ? !!(auth['xai-oauth'] || auth.xai) : null }],
    },
    {
      id: 'ollama-cloud',
      name: 'Ollama Cloud',
      plan: null,
      renews: null,
      kind: 'api_key',
      harnesses: [
        { name: 'Hermes', signedIn: hermes('ollama-cloud') },
        { name: 'Pi', signedIn: ollamaReady || !!pi['ollama-cloud'] },
        { name: 'OpenCode', signedIn: ollamaReady },
        { name: 'Codex', signedIn: ollamaReady },
        { name: 'Claude Code', signedIn: ollamaReady },
        { name: 'DeepSeek Harness', signedIn: ollamaReady },
      ],
    },
  ];
  const harnessId: Record<string, string> = {
    Hermes: 'hermes',
    Codex: 'codex',
    'Claude Code': 'claude-code',
    Pi: 'pi',
    OpenCode: 'opencode',
    'DeepSeek Harness': 'deepseek',
    'Gemini CLI': 'gemini',
  };
  // Connections turned off on this server (HIDDEN_PROVIDERS) are not shown.
  // Harnesses turned off (HIDDEN_HARNESSES) leave every Subscriptions row too.
  return rows
    .filter((r) => !(ROW_PROVIDERS[r.id] ?? [r.id]).some((id) => env.hiddenProviders.includes(id)))
    .map((r) => ({ ...r, harnesses: r.harnesses.filter((h) => !env.hiddenHarnesses.includes(harnessId[h.name] ?? '')) }));
}
