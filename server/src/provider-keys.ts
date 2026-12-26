import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { env } from './env.js';
import { profile } from './profile.js';

/**
 * Model API keys the owner pastes under Settings → Subscriptions, for every bot that runs on Hermes (the primary
 * agent and the managed ones). Bot HQ keeps them in one private file beside its database, writes them into each
 * agent's .env, and never sends one back to a browser or a log.
 */

export interface KeyProvider {
  id: string;
  name: string;
  /** The variables Hermes reads the key from. */
  env: string[];
  keyUrl: string;
  note: string;
}

export const CHEAPER = 'cheaper-inference';
export const CHEAPER_BASE_URL = 'https://api.cheaperinference.com/v1';

export const MODAL = 'modal';
/** Modal's gateway to every pay-per-token Model API a token can reach (modal.com/docs/guide/endpoint-integrations). */
export const modalUrl = () => (process.env.MODAL_INFERENCE_URL || 'https://inference.us-west.modal.direct/v1').replace(/\/+$/, '');

export const KEY_PROVIDERS: KeyProvider[] = [
  { id: 'xai', name: 'xAI Grok', env: ['XAI_API_KEY'], keyUrl: 'https://console.x.ai/', note: 'Grok models, billed to the key.' },
  { id: 'openai', name: 'OpenAI', env: ['OPENAI_API_KEY'], keyUrl: 'https://platform.openai.com/api-keys', note: 'GPT models, billed to the key. Separate from a ChatGPT sign-in.' },
  { id: 'anthropic', name: 'Anthropic', env: ['ANTHROPIC_API_KEY'], keyUrl: 'https://console.anthropic.com/settings/keys', note: 'Hermes uses this key ahead of a Claude subscription sign-in, so Claude use is billed to the key.' },
  // Hermes reads GOOGLE_API_KEY before GEMINI_API_KEY, so both are written.
  { id: 'gemini', name: 'Google Gemini', env: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], keyUrl: 'https://aistudio.google.com/apikey', note: 'Gemini models.' },
  { id: 'openrouter', name: 'OpenRouter', env: ['OPENROUTER_API_KEY'], keyUrl: 'https://openrouter.ai/keys', note: 'Many labs through one key.' },
  { id: 'deepseek', name: 'DeepSeek', env: ['DEEPSEEK_API_KEY'], keyUrl: 'https://platform.deepseek.com/api_keys', note: 'DeepSeek models.' },
  { id: 'ollama-cloud', name: 'Ollama Cloud', env: ['OLLAMA_API_KEY'], keyUrl: 'https://ollama.com/settings/keys', note: 'Open models (DeepSeek, Qwen, Kimi…) on Ollama’s cloud. With FREE_PROVIDER=hq-free it also serves other accounts’ bots, such as the demo, through Bot HQ, so the key stays on the server.' },
  { id: 'opencode-zen', name: 'OpenCode Zen', env: ['OPENCODE_ZEN_API_KEY'], keyUrl: 'https://opencode.ai/auth', note: 'OpenCode’s model gateway.' },
  { id: MODAL, name: 'Modal', env: ['MODAL_PROXY_TOKEN'], keyUrl: 'https://modal.com/settings/proxy-auth-tokens', note: 'Open models (MiniMax M4, DeepSeek V4.1 Flash…) on Modal’s Model APIs, paid per token, with no GPU to rent. Create the Model APIs on Modal first, then paste the proxy token as wk-….ws-…. Save it again after adding a Model API.' },
  { id: CHEAPER, name: 'Cheaper Inference', env: ['CHEAPER_INFERENCE_API_KEY'], keyUrl: 'https://www.cheaperinference.com/', note: 'A marketplace that resells model capacity: what a bot sends passes through it. Also adds its tools, which ask before running.' },
];

export const keyProvider = (id: string) => KEY_PROVIDERS.find((p) => p.id === id) ?? null;

export class KeyError extends Error {}

/** A key as it may be written into a .env file: one run of printable characters, none that a .env reader treats specially. */
export function cleanKey(v: unknown): string {
  const key = typeof v === 'string' ? v.trim() : '';
  if (key.length < 8 || key.length > 500 || !/^[A-Za-z0-9._~+/=:-]+$/.test(key)) throw new KeyError('That doesn’t look like an API key. Paste the key on its own.');
  return key;
}

const storeFile = () => process.env.PROVIDER_KEYS_FILE || profile.paths.providerKeys;

/** The file as stored: a key per provider, or null where the owner removed one here. Throws if it can't be read. */
function readStore(): Record<string, string | null> {
  let text: string;
  try { text = fs.readFileSync(storeFile(), 'utf8'); } catch (e: any) { if (e?.code === 'ENOENT') return {}; throw e; }
  const v = JSON.parse(text);
  return Object.fromEntries(Object.entries(v ?? {}).filter(([id, k]) => keyProvider(id) && (typeof k === 'string' || k === null))) as Record<string, string | null>;
}

const readableStore = () => { try { return readStore(); } catch { console.warn('[keys] could not read the saved keys'); return {}; } };

export function savedKeys(): Record<string, string> {
  return Object.fromEntries(Object.entries(readableStore()).filter(([, k]) => typeof k === 'string')) as Record<string, string>;
}

/** Variables whose value is decided here (saved or removed), so the server's own environment must not fill them back in. */
export const decidedEnv = (): Set<string> => new Set(Object.keys(readableStore()).flatMap((id) => keyProvider(id)!.env));

/** Changes whenever a key does, so an agent started before a change can be told apart. Empty until a key is first saved. */
export function keysStamp(): string {
  const all = readableStore();
  const ids = Object.keys(all).sort();
  return ids.length ? crypto.createHash('sha256').update(JSON.stringify(ids.map((id) => [id, all[id]]))).digest('hex').slice(0, 16) : '';
}

function replaceFile(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

export function storeKey(id: string, key: string | null) {
  // Read strictly: writing over a file that can't be read would lose every other key.
  const all = readStore();
  all[id] = key;
  replaceFile(storeFile(), JSON.stringify(all, null, 2));
}

/** The variables every Hermes agent should have for the saved keys. */
export function savedEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [id, key] of Object.entries(savedKeys())) for (const name of keyProvider(id)!.env) out[name] = key;
  return out;
}

/**
 * The text of a .env file with these variables set (a string) or taken out (null). Every other line stays as it was.
 * A variable is only taken out while it still holds `previous`: a value someone put there by hand is theirs.
 */
export function patchEnv(text: string, changes: Record<string, string | null>, previous: string | null = null): string {
  const lines = text.split('\n');
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  const done = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || !Object.hasOwn(changes, m[1])) { out.push(line); continue; }
    const [, name, raw] = m;
    const next = changes[name];
    if (next === null) { if (raw.replace(/^(["'])(.*)\1$/, '$2') !== previous) out.push(line); continue; }
    if (!done.has(name)) out.push(`${name}=${next}`);
    done.add(name);
  }
  for (const [name, next] of Object.entries(changes)) if (next !== null && !done.has(name)) out.push(`${name}=${next}`);
  return out.length ? `${out.join('\n')}\n` : '';
}

/** Rewrites a private file only when the patch changes it, keeping one copy of how it was before the first change. */
export function patchFile(file: string, patch: (text: string) => string): boolean {
  let text: string | null = null;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e: any) { if (e?.code !== 'ENOENT') throw e; }
  const next = patch(text ?? '');
  if (next === (text ?? '')) return false;
  const backup = `${file}.pre-bothq-keys`;
  if (text !== null && !fs.existsSync(backup)) replaceFile(backup, text);
  replaceFile(file, next);
  return true;
}

/** Models with a one-million-token window, for when the gateway doesn't say: Hermes can't tell from a hostname. */
const MILLION = /minimax-m4|deepseek-v4/i;

export interface ModalModel { id: string; context?: number }

/** Kept beside the keys: Hermes shows only the models written in its config for a provider a bot isn't using yet. */
const modalModelsFile = () => path.join(path.dirname(storeFile()), 'modal-models.json');

export function modalModels(): ModalModel[] {
  try { const v = JSON.parse(fs.readFileSync(modalModelsFile(), 'utf8')); return Array.isArray(v) ? v.filter((m) => typeof m?.id === 'string') : []; } catch { return []; }
}

export const storeModalModels = (models: ModalModel[]) => replaceFile(modalModelsFile(), JSON.stringify(models, null, 2));

/** The Model APIs this token can call. Also proves the token, so a wrong one is refused before any agent gets it. */
export async function fetchModalModels(key: string): Promise<ModalModel[]> {
  if (!/^wk-[^.]+\.ws-[^.]+$/.test(key)) throw new KeyError('Paste the token’s ID and secret joined by a period: wk-….ws-…');
  let r: Response;
  try { r = await fetch(`${modalUrl()}/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20_000) }); }
  catch { throw new KeyError('Modal did not answer. Try again in a minute.'); }
  if (r.status === 401 || r.status === 403) throw new KeyError('Modal refused that token.');
  if (!r.ok) throw new KeyError(`Modal answered ${r.status}. Try again in a minute.`);
  const body: any = await r.json().catch(() => null);
  const models = (Array.isArray(body?.data) ? body.data : [])
    .filter((m: any) => typeof m?.id === 'string' && /^[A-Za-z0-9._:/-]{1,200}$/.test(m.id))
    .map((m: any): ModalModel => {
      const context = [m.max_model_len, m.context_length].find((n) => Number.isInteger(n) && n > 0) ?? (MILLION.test(`${m.id} ${m.root ?? ''}`) ? 1_000_000 : undefined);
      return context ? { id: m.id, context } : { id: m.id };
    });
  if (!models.length) throw new KeyError('That token works, but it can’t reach any Model API yet. Create one on Modal, then save the token again.');
  return models;
}

/** Modal as Hermes reads it. The header keeps one conversation on one server, so repeated input is billed at the cached rate. */
export const modalEntry = () => ({
  name: MODAL, base_url: modalUrl(), key_env: 'MODAL_PROXY_TOKEN', api_mode: 'chat_completions',
  session_affinity_header: 'Modal-Routing-Affinity-Key', discover_models: false,
  models: Object.fromEntries(modalModels().map((m) => [m.id, m.context ? { context_length: m.context } : {}])),
});

/** What Cheaper Inference adds to an agent's config while its key is saved: its models, and its tools through Bot HQ. */
export function cheaperEntries(slug: string, token: string) {
  return {
    provider: { name: CHEAPER, base_url: CHEAPER_BASE_URL, key_env: 'CHEAPER_INFERENCE_API_KEY' },
    mcp: { url: `${env.mcpBaseUrl}/mcp/${slug}/${CHEAPER}`, headers: { Authorization: `Bearer ${token}` }, timeout: 1800, connect_timeout: 30 },
  };
}

/** Adds, updates or removes Modal in a config.yaml. An entry named the same but pointing elsewhere is not ours. */
function patchModal(doc: YAML.Document, on: boolean): boolean {
  const list: any[] = (doc.toJS() ?? {}).custom_providers;
  const providers = Array.isArray(list) ? list : [];
  const at = providers.findIndex((p) => p?.name === MODAL);
  if (at >= 0 && providers[at]?.base_url !== modalUrl()) return false;
  if (!on) { if (at >= 0) doc.deleteIn(['custom_providers', at]); return at >= 0; }
  const want = modalEntry();
  if (at >= 0) {
    if (JSON.stringify(providers[at]) === JSON.stringify(want)) return false;
    doc.setIn(['custom_providers', at], doc.createNode(want));
  } else if (Array.isArray(list)) doc.addIn(['custom_providers'], doc.createNode(want));
  else doc.setIn(['custom_providers'], doc.createNode([want]));
  return true;
}

/**
 * Adds or removes the saved providers' entries in a config.yaml, leaving the rest of the file (comments included) as
 * it was. `wanted` is Cheaper Inference's; false (another account's bot) keeps every one of them out.
 */
export function patchConfig(text: string, slug: string, token: string, wanted?: boolean): string {
  const on = wanted ?? !!savedKeys()[CHEAPER];
  const doc = YAML.parseDocument(text);
  if (doc.errors.length) throw new Error('the agent’s config.yaml could not be read');
  const now: any = doc.toJS() ?? {};
  const want = cheaperEntries(slug, token);
  const providers: any[] = Array.isArray(now.custom_providers) ? now.custom_providers : [];
  const at = providers.findIndex((p) => p?.name === CHEAPER);
  // Only an entry pointing where ours points is ours to change or remove.
  const ourProvider = at >= 0 && providers[at]?.base_url === CHEAPER_BASE_URL;
  const server = now.mcp_servers?.[CHEAPER];
  const ourServer = !!server && String(server.url ?? '').startsWith(`${env.mcpBaseUrl}/mcp/`);
  let changed = false;
  if (on) {
    if (at < 0) {
      if (Array.isArray(now.custom_providers)) doc.addIn(['custom_providers'], doc.createNode(want.provider));
      else doc.setIn(['custom_providers'], doc.createNode([want.provider]));
      changed = true;
    }
    if (!server || (ourServer && JSON.stringify(server) !== JSON.stringify(want.mcp))) {
      if (!now.mcp_servers) doc.setIn(['mcp_servers'], doc.createNode({ [CHEAPER]: want.mcp }));
      else doc.setIn(['mcp_servers', CHEAPER], doc.createNode(want.mcp));
      changed = true;
    }
  } else {
    if (ourProvider) { doc.deleteIn(['custom_providers', at]); changed = true; }
    if (ourServer) { doc.deleteIn(['mcp_servers', CHEAPER]); changed = true; }
  }
  if (patchModal(doc, wanted !== false && !!savedKeys()[MODAL])) changed = true;
  return changed ? doc.toString({ lineWidth: 0 }) : text;
}
