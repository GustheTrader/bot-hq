/**
 * OpenAI-compatible chat client for persistent heir-swarm agents.
 * Default is DeepSeek on Ollama Cloud. Tests pass a fake fetch. The API key is never put in an error or a log.
 */

import { loadLlmConfig, type LlmConfig } from './config.js';
import { HeirSwarmError } from './safety.js';

export interface LlmMessage {
  system: string;
  user: string;
  model?: string;
}

export interface LlmClient {
  readonly config: LlmConfig;
  complete(message: LlmMessage): Promise<string>;
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export function createLlmClient(env: NodeJS.ProcessEnv, fetchImpl?: FetchLike): LlmClient {
  const config = loadLlmConfig(env);
  const doFetch: FetchLike = fetchImpl ?? (async (url, init) => {
    const res = await fetch(url, init);
    return { ok: res.ok, status: res.status, text: () => res.text() };
  });
  return {
    config,
    async complete(message) {
      if (!config.apiKey) {
        throw new HeirSwarmError(`${config.apiKeyEnv} is not set. Persistent agents need an Ollama Cloud key in the environment.`, 'llm_auth');
      }
      const model = message.model || config.model;
      let res: { ok: boolean; status: number; text(): Promise<string> };
      try {
        res = await doFetch(`${config.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model,
            temperature: 0,
            messages: [
              { role: 'system', content: message.system },
              { role: 'user', content: message.user },
            ],
          }),
        });
      } catch {
        throw new HeirSwarmError('LLM request failed (network).', 'llm_network');
      }
      if (!res.ok) throw new HeirSwarmError(`LLM request failed (${res.status}).`, 'llm_http');
      let body: unknown;
      try { body = JSON.parse(await res.text()); } catch { throw new HeirSwarmError('LLM response was not JSON.', 'llm_parse'); }
      const content = (body as { choices?: { message?: { content?: unknown } }[] })?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim()) throw new HeirSwarmError('LLM response was empty.', 'llm_empty');
      return content;
    },
  };
}
