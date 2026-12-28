import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_OLLAMA_MODEL,
  OLLAMA_CLOUD_ORIGIN,
  OLLAMA_CLOUD_URL,
  OLLAMA_MODELS,
  OLLAMA_MODEL_NAMES,
  OLLAMA_PROVIDER,
  bareOllamaModel,
  isOllamaModel,
  wantsOllama,
} from './ollama-models.js';

/**
 * Per-bot harness files that register Ollama Cloud and, when the turn should use it, make it the
 * default. Keys stay in the process environment (`OLLAMA_API_KEY`); nothing here writes a secret.
 */

const MARK = 'bothq-ollama';

function readText(file: string): string {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function readJson(file: string): any {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

/** A linked shared file becomes a private copy so Bot HQ can add Ollama without editing the owner's. */
function materialize(file: string, shared?: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    if (fs.lstatSync(file).isSymbolicLink()) {
      const target = fs.readlinkSync(file);
      fs.unlinkSync(file);
      const from = path.isAbsolute(target) ? target : path.resolve(path.dirname(file), target);
      if (fs.existsSync(from)) fs.copyFileSync(from, file);
    }
  } catch { /* not there yet */ }
  if (!fs.existsSync(file) && shared && fs.existsSync(shared)) fs.copyFileSync(shared, file);
}

function writePrivate(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

function piModels(existing: any) {
  const providers = existing?.providers && typeof existing.providers === 'object' ? { ...existing.providers } : {};
  const prev = providers[OLLAMA_PROVIDER] && typeof providers[OLLAMA_PROVIDER] === 'object' ? providers[OLLAMA_PROVIDER] : {};
  const have = new Map<string, any>((Array.isArray(prev.models) ? prev.models : []).map((m: any) => [String(m?.id ?? ''), m]));
  for (const id of OLLAMA_MODELS) {
    if (!have.has(id)) have.set(id, { id, name: OLLAMA_MODEL_NAMES[id], reasoning: true, contextWindow: 1_048_576, input: ['text', 'image'] });
  }
  providers[OLLAMA_PROVIDER] = {
    ...prev,
    name: prev.name ?? 'Ollama Cloud',
    baseUrl: prev.baseUrl ?? OLLAMA_CLOUD_URL,
    api: prev.api ?? 'openai-completions',
    apiKey: prev.apiKey ?? '$OLLAMA_API_KEY',
    compat: { supportsDeveloperRole: false, ...(prev.compat ?? {}) },
    models: [...have.values()].filter((m) => m?.id),
  };
  return { ...existing, providers };
}

function writePi(dir: string, useOllama: boolean, model: string) {
  const modelsFile = path.join(dir, 'models.json');
  const settingsFile = path.join(dir, 'settings.json');
  materialize(modelsFile);
  materialize(settingsFile);
  writePrivate(modelsFile, `${JSON.stringify(piModels(readJson(modelsFile)), null, 2)}\n`);
  const settings = readJson(settingsFile);
  if (useOllama) {
    settings.defaultProvider = OLLAMA_PROVIDER;
    settings.defaultModel = bareOllamaModel(model);
  } else if (settings.defaultProvider === OLLAMA_PROVIDER) {
    delete settings.defaultProvider;
    delete settings.defaultModel;
  }
  writePrivate(settingsFile, `${JSON.stringify(settings, null, 2)}\n`);
}

function writeOpenCode(file: string, useOllama: boolean, model: string) {
  materialize(file);
  const cfg = readJson(file);
  const provider = cfg.provider && typeof cfg.provider === 'object' ? { ...cfg.provider } : {};
  const prev = provider[OLLAMA_PROVIDER] && typeof provider[OLLAMA_PROVIDER] === 'object' ? provider[OLLAMA_PROVIDER] : {};
  const models = { ...(prev.models && typeof prev.models === 'object' ? prev.models : {}) };
  for (const id of OLLAMA_MODELS) models[id] = { name: OLLAMA_MODEL_NAMES[id], ...(models[id] ?? {}) };
  provider[OLLAMA_PROVIDER] = {
    ...prev,
    npm: prev.npm ?? '@ai-sdk/openai-compatible',
    name: prev.name ?? 'Ollama Cloud',
    options: { baseURL: OLLAMA_CLOUD_URL, ...(prev.options ?? {}) },
    models,
  };
  cfg.provider = provider;
  if (useOllama) cfg.model = `ollama-cloud/${bareOllamaModel(model)}`;
  else if (typeof cfg.model === 'string' && cfg.model.startsWith('ollama-cloud/')) delete cfg.model;
  writePrivate(file, `${JSON.stringify(cfg, null, 2)}\n`);
}

/** Root keys sit before the first `[table]`. A match inside a profile must not be rewritten. */
function tomlRoot(text: string): { root: string; rest: string } {
  const table = text.search(/^\[/m);
  if (table < 0) return { root: text, rest: '' };
  return { root: text.slice(0, table), rest: text.slice(table) };
}

function upsertTomlKey(text: string, key: string, value: string): string {
  const line = `${key} = "${value}"`;
  const { root, rest } = tomlRoot(text);
  const re = new RegExp(`^${key}\\s*=\\s*.*$`, 'm');
  const nextRoot = re.test(root)
    ? root.replace(re, line)
    : `${root.trimEnd()}${root.trim() ? '\n' : ''}${line}\n`;
  if (!rest) return nextRoot.endsWith('\n') ? nextRoot : `${nextRoot}\n`;
  return `${nextRoot.replace(/\n*$/, '\n')}\n${rest}`;
}

function dropTomlKey(text: string, key: string): string {
  const { root, rest } = tomlRoot(text);
  const nextRoot = root.replace(new RegExp(`^${key}\\s*=\\s*.*\\n?`, 'm'), '');
  return rest ? `${nextRoot.replace(/\n*$/, '\n')}${rest}` : nextRoot;
}

function tomlValue(text: string, key: string): string | null {
  const { root } = tomlRoot(text);
  const m = root.match(new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, 'm'));
  return m ? m[1] : null;
}

function writeCodex(file: string, useOllama: boolean, model: string) {
  materialize(file);
  let text = readText(file);
  const section = [
    `[model_providers.${OLLAMA_PROVIDER}]`,
    `name = "Ollama Cloud"`,
    `base_url = "${OLLAMA_CLOUD_URL}"`,
    `env_key = "OLLAMA_API_KEY"`,
    `wire_api = "chat"`,
    '',
  ].join('\n');
  const block = new RegExp(`\\[model_providers\\.${OLLAMA_PROVIDER}\\][\\s\\S]*?(?=\\n\\[|$)`);
  if (block.test(text)) text = text.replace(block, section.trimEnd());
  else text = `${text.trimEnd()}${text.trim() ? '\n\n' : ''}${section}`;
  if (useOllama) {
    text = upsertTomlKey(text, 'model', bareOllamaModel(model));
    text = upsertTomlKey(text, 'model_provider', OLLAMA_PROVIDER);
  } else if (tomlValue(text, 'model_provider') === OLLAMA_PROVIDER) {
    text = dropTomlKey(text, 'model_provider');
    if (isOllamaModel(tomlValue(text, 'model') ?? '')) text = dropTomlKey(text, 'model');
  }
  writePrivate(file, text.endsWith('\n') ? text : `${text}\n`);
}

const NATIVE_CLAUDE = `${MARK}-native`;

function writeClaude(dir: string, useOllama: boolean, model: string) {
  const file = path.join(dir, 'settings.json');
  materialize(file);
  const settings = readJson(file);
  const env = settings.env && typeof settings.env === 'object' ? { ...settings.env } : {};
  if (useOllama) {
    // Keep any settings-level Anthropic credentials so a later native turn can restore them.
    // The Ollama key itself stays in the process environment, never in this file.
    if (settings[NATIVE_CLAUDE] === undefined) {
      settings[NATIVE_CLAUDE] = {
        ANTHROPIC_AUTH_TOKEN: typeof env.ANTHROPIC_AUTH_TOKEN === 'string' ? env.ANTHROPIC_AUTH_TOKEN : null,
        ANTHROPIC_API_KEY: typeof env.ANTHROPIC_API_KEY === 'string' ? env.ANTHROPIC_API_KEY : null,
        model: typeof settings.model === 'string' ? settings.model : null,
      };
    }
    env.ANTHROPIC_BASE_URL = OLLAMA_CLOUD_ORIGIN;
    env.ANTHROPIC_MODEL = bareOllamaModel(model);
    delete env.ANTHROPIC_AUTH_TOKEN;
    delete env.ANTHROPIC_API_KEY;
    settings.model = bareOllamaModel(model);
  } else if (env.ANTHROPIC_BASE_URL === OLLAMA_CLOUD_ORIGIN || settings[NATIVE_CLAUDE]) {
    const stash = settings[NATIVE_CLAUDE] && typeof settings[NATIVE_CLAUDE] === 'object' ? settings[NATIVE_CLAUDE] : null;
    delete env.ANTHROPIC_BASE_URL;
    delete env.ANTHROPIC_MODEL;
    if (stash) {
      if (typeof stash.ANTHROPIC_AUTH_TOKEN === 'string' && stash.ANTHROPIC_AUTH_TOKEN) env.ANTHROPIC_AUTH_TOKEN = stash.ANTHROPIC_AUTH_TOKEN;
      else delete env.ANTHROPIC_AUTH_TOKEN;
      if (typeof stash.ANTHROPIC_API_KEY === 'string' && stash.ANTHROPIC_API_KEY) env.ANTHROPIC_API_KEY = stash.ANTHROPIC_API_KEY;
      else delete env.ANTHROPIC_API_KEY;
      if (typeof stash.model === 'string' && stash.model) settings.model = stash.model;
      else if (isOllamaModel(settings.model)) delete settings.model;
      delete settings[NATIVE_CLAUDE];
    } else if (isOllamaModel(settings.model)) {
      delete settings.model;
    }
  }
  settings.env = env;
  settings[MARK] = true;
  writePrivate(file, `${JSON.stringify(settings, null, 2)}\n`);
}

function writeDeepseek(home: string, useOllama: boolean, model: string) {
  const patch = path.join(home, 'profiles', 'acp', 'cordis.patch.yml');
  materialize(patch);
  const models = OLLAMA_MODELS.map((id) => `          - id: ${id}\n            name: ${OLLAMA_MODEL_NAMES[id]}\n            contextWindow: 1048576\n            maxTokens: 8192\n            input: [text, image]`).join('\n');
  const block = [
    `# ${MARK}`,
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    `      ${OLLAMA_PROVIDER}:`,
    '        displayName: Ollama Cloud',
    '        api: openai-completions',
    `        baseURL: ${OLLAMA_CLOUD_URL}`,
    '        apiKeyEnv: OLLAMA_API_KEY',
    '        models:',
    models,
    ...(useOllama ? [
      '- id: acp-server',
      '  config:',
      `    provider: ${OLLAMA_PROVIDER}`,
      `    model: ${bareOllamaModel(model)}`,
    ] : []),
    `# /${MARK}`,
    '',
  ].join('\n');
  const existing = readText(patch);
  const start = existing.indexOf(`# ${MARK}`);
  const endMark = `# /${MARK}`;
  let next: string;
  if (start >= 0) {
    const end = existing.indexOf(endMark, start);
    const after = end >= 0 ? existing.slice(end + endMark.length).replace(/^\n/, '') : '';
    next = `${existing.slice(0, start)}${block}${after}`;
  } else {
    next = `${existing.trimEnd()}${existing.trim() ? '\n\n' : ''}${block}`;
  }
  writePrivate(patch, next.endsWith('\n') ? next : `${next}\n`);
}

export interface OllamaHarnessDirs {
  HOME?: string;
  CODEX_HOME?: string;
  CLAUDE_CONFIG_DIR?: string;
  PI_CODING_AGENT_DIR?: string;
  DSH_HOME?: string;
  OPENCODE_CONFIG?: string;
}

/** Register the Ollama mix for this harness, and point its default at Ollama when the turn should use it. */
export function ensureOllamaHarness(harness: string, dirs: OllamaHarnessDirs, model: string | null | undefined, applyDefault = wantsOllama(harness, model)) {
  if (harness === 'gemini' || harness === 'hermes') return;
  const useOllama = applyDefault && wantsOllama(harness, model);
  const pick = model && wantsOllama(harness, model) ? model : DEFAULT_OLLAMA_MODEL;
  const home = dirs.HOME || os.homedir();
  try {
    if (harness === 'pi') writePi(dirs.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent'), useOllama, pick);
    else if (harness === 'opencode') writeOpenCode(dirs.OPENCODE_CONFIG || path.join(home, '.config', 'opencode', 'opencode.json'), useOllama, pick);
    else if (harness === 'codex') writeCodex(path.join(dirs.CODEX_HOME || path.join(home, '.codex'), 'config.toml'), useOllama, pick);
    else if (harness === 'claude-code') writeClaude(dirs.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), useOllama, pick);
    else if (harness === 'deepseek') writeDeepseek(dirs.DSH_HOME || path.join(home, '.dsh'), useOllama, pick);
  } catch { /* a harness still starts; the turn reports a missing model */ }
}

/** Environment a harness process needs to reach Ollama Cloud. The key is never logged. */
export function ollamaHarnessEnv(harness: string, key: string, model: string | null | undefined): Record<string, string> {
  if (!key || harness === 'gemini' || harness === 'hermes' || !wantsOllama(harness, model)) return {};
  const out: Record<string, string> = { OLLAMA_API_KEY: key };
  const pick = bareOllamaModel(model || DEFAULT_OLLAMA_MODEL);
  if (harness === 'claude-code') {
    out.ANTHROPIC_BASE_URL = OLLAMA_CLOUD_ORIGIN;
    out.ANTHROPIC_AUTH_TOKEN = key;
    out.ANTHROPIC_API_KEY = '';
    out.ANTHROPIC_MODEL = pick;
  }
  if (harness === 'deepseek') {
    out.DSH_PROVIDER = OLLAMA_PROVIDER;
    out.DSH_MODEL = pick;
  }
  if (harness === 'opencode') out.OPENCODE_CONFIG_MODEL = `ollama-cloud/${pick}`;
  return out;
}
