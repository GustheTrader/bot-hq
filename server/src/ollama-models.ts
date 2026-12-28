/**
 * Ollama Cloud models Bot HQ offers on every harness that can call Ollama.
 *
 * The computer's Ollama key stays in Settings → Subscriptions (or OLLAMA_API_KEY). Nothing here
 * stores or prints a key. Dated tags follow Ollama Cloud's own ids (`name:MMDD`).
 */

export const OLLAMA_PROVIDER = 'ollama-cloud';
export const OLLAMA_CLOUD_URL = (process.env.OLLAMA_CLOUD_URL ?? 'https://ollama.com/v1').replace(/\/+$/, '');
/** Anthropic-compatible root Claude Code uses. Leave `/v1` off: Messages is `/v1/messages`. */
export const OLLAMA_CLOUD_ORIGIN = OLLAMA_CLOUD_URL.replace(/\/v1$/, '');

/** Default Ollama model wherever Bot HQ picks one. */
export const DEFAULT_OLLAMA_MODEL = 'deepseek-v4.1-flash:1214';

/**
 * Models present on this Ollama Cloud account, newest default first.
 * Pro stays in the mix as the higher-quality option.
 */
export const OLLAMA_MODELS = [
  DEFAULT_OLLAMA_MODEL,
  'deepseek-v4.1-flash',
  'deepseek-v4.1-flash:1017',
  'deepseek-v4-pro:0813',
] as const;

export type OllamaModelId = (typeof OLLAMA_MODELS)[number];

export const OLLAMA_MODEL_NAMES: Record<OllamaModelId, string> = {
  'deepseek-v4.1-flash:1214': 'DeepSeek V4.1 Flash 1214',
  'deepseek-v4.1-flash': 'DeepSeek V4.1 Flash',
  'deepseek-v4.1-flash:1017': 'DeepSeek V4.1 Flash 1017',
  'deepseek-v4-pro:0813': 'DeepSeek V4 Pro 0813',
};

/** Harnesses that can call Ollama Cloud. Gemini CLI speaks only the Gemini API. */
export const OLLAMA_HARNESSES = ['hermes', 'codex', 'claude-code', 'pi', 'opencode', 'deepseek'] as const;

export const isOllamaModel = (v: unknown): v is OllamaModelId =>
  typeof v === 'string' && (OLLAMA_MODELS as readonly string[]).includes(bareOllamaModel(v));

/** Strip a provider prefix (`ollama-cloud/…` or `ollama-cloud::…`) if the harness uses one. */
export function bareOllamaModel(id: string): string {
  const trimmed = id.trim();
  const slash = trimmed.indexOf('/');
  if (slash > 0 && /^(ollama-cloud|ollama)$/i.test(trimmed.slice(0, slash))) return trimmed.slice(slash + 1);
  const sep = trimmed.indexOf('::');
  if (sep > 0 && /^(ollama-cloud|ollama)$/i.test(trimmed.slice(0, sep))) return trimmed.slice(sep + 2);
  return trimmed;
}

/** How this harness names an Ollama model in its own picker. */
export function harnessOllamaModelId(harness: string, model: string = DEFAULT_OLLAMA_MODEL): string {
  const bare = bareOllamaModel(model);
  if (harness === 'opencode') return `ollama-cloud/${bare}`;
  if (harness === 'deepseek') return `ollama-cloud::${bare}`;
  return bare;
}

/** The default model id for a harness, or null when that harness cannot run Ollama. */
export function defaultHarnessModel(harness: string): string | null {
  if (harness === 'gemini' || harness === 'hermes') return harness === 'hermes' ? DEFAULT_OLLAMA_MODEL : null;
  if ((OLLAMA_HARNESSES as readonly string[]).includes(harness)) return harnessOllamaModelId(harness);
  return null;
}

/**
 * The model a bot starts on. The computer owner defaults to Ollama. Another account keeps the
 * harness's own default until it brings an Ollama Cloud key of its own.
 */
export function defaultHarnessModelFor(harness: string, canUseOllama: boolean): string | null {
  return canUseOllama ? defaultHarnessModel(harness) : null;
}

/** True when a saved model (or an empty "use the default") should run on Ollama. */
export function wantsOllama(harness: string, model: string | null | undefined): boolean {
  if (harness === 'gemini') return false;
  if (!model) return harness !== 'hermes';
  return isOllamaModel(model);
}

export function ollamaModelChoices(harness: string): { value: string; name: string }[] {
  return OLLAMA_MODELS.map((id) => ({
    value: harnessOllamaModelId(harness, id),
    name: `${OLLAMA_MODEL_NAMES[id]} · Ollama`,
  }));
}

/** Put the Ollama mix in front of a harness's own list, without dropping models it already offers. */
export function mergeOllamaModels(
  harness: string,
  listed: { value: string; name: string }[],
  current: string | null,
  preferOllama = true,
): { models: { value: string; name: string }[]; current: string | null } {
  if (harness === 'gemini') return { models: listed, current };
  // Without a key the Ollama mix cannot run, so it must not appear as a choice.
  if (!preferOllama) return { models: listed, current };
  const seen = new Set(listed.map((m) => m.value));
  const extra = ollamaModelChoices(harness).filter((m) => !seen.has(m.value) && !listed.some((x) => bareOllamaModel(x.value) === bareOllamaModel(m.value)));
  const models = [...extra, ...listed];
  const fallback = defaultHarnessModel(harness);
  // Keep a model the harness already named. An empty default becomes the Ollama mix's first model
  // when this account can use Ollama.
  return { models, current: current || (preferOllama ? fallback : current) };
}

/** Same mix for Hermes' Ollama Cloud provider in the Engine panel. */
export function mergeOllamaProviderModels(models: string[]): string[] {
  return [...new Set([...OLLAMA_MODELS, ...models])];
}

/**
 * Provider and model a Hermes turn should send. A saved provider is kept. An unset provider uses
 * Ollama only for the computer owner; another account leaves the engine default (the free model).
 */
export function hermesTurnFields(
  provider: string | null | undefined,
  model: string | null | undefined,
  ownerOllamaDefault: boolean,
): { model: string; provider?: string } {
  if (provider) return { model: model || 'hermes-agent', provider };
  if (ownerOllamaDefault) return { model: model || DEFAULT_OLLAMA_MODEL, provider: OLLAMA_PROVIDER };
  return { model: model || 'hermes-agent' };
}
