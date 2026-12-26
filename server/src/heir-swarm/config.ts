/**
 * Env for the heir swarm. Defaults: Bot HQ dispatch, fixtures as input, a new file under data/heir-swarm,
 * and DeepSeek on Ollama Cloud for the persistent model. Nothing here reads or prints secret values.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HeirSwarmError } from './safety.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');

export const DEFAULT_OLLAMA_BASE_URL = 'https://ollama.com/v1';
export const DEFAULT_HEIR_MODEL = 'deepseek-v4.1-flash:1214';
/** Models present on this Ollama Cloud account. Pro is opt-in via HEIR_LLM_MODEL. */
export const OLLAMA_DEEPSEEK_MODELS = ['deepseek-v4.1-flash:1214', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash:1017', 'deepseek-v4-pro:0813'] as const;

export const DEFAULT_INPUT = path.join(REPO_ROOT, 'server/fixtures/heir-swarm');
export const DEFAULT_OUTPUT = path.join(REPO_ROOT, 'data/heir-swarm/proposals.sqlite');

/** Same rule as routes-grok.ts: a positive finite number, otherwise the default. Zero does not raise a cap. */
export function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const v = Number(env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
}

export function grokCaps(env: NodeJS.ProcessEnv): { openPerBot: number; perDay: number } {
  return {
    openPerBot: positiveInt(env, 'GROK_MAX_OPEN_PER_BOT', 3),
    perDay: positiveInt(env, 'GROK_MAX_JOBS_PER_DAY', 50),
  };
}

/**
 * When GROK_INTEGRATION_BOT_IDS is set, only those bots may receive Grok-bridge jobs (fail closed if it is empty).
 * When it is unset, the swarm's own worker ids are used. The live bridge still fail-closes on an empty list.
 */
export function integrationAllowlist(env: NodeJS.ProcessEnv): Set<string> | null {
  if (env.GROK_INTEGRATION_BOT_IDS === undefined) return null;
  return new Set(env.GROK_INTEGRATION_BOT_IDS.split(',').map((s) => s.trim()).filter(Boolean));
}

export function workerBotIds(env: NodeJS.ProcessEnv): string[] {
  const allow = integrationAllowlist(env);
  if (allow) return [...allow];
  const raw = env.HEIR_SWARM_WORKER_BOTS ?? 'heir-worker';
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

export function coordinatorBotId(env: NodeJS.ProcessEnv): string {
  return (env.HEIR_SWARM_COORDINATOR_BOT ?? 'heir-coordinator').trim() || 'heir-coordinator';
}

export type RuntimeName = 'bothq' | 'cloudroom';

export function runtimeName(env: NodeJS.ProcessEnv): RuntimeName {
  const v = (env.HEIR_SWARM_RUNTIME ?? 'bothq').trim().toLowerCase();
  if (v === 'bothq' || v === 'bot-hq' || v === 'hq') return 'bothq';
  if (v === 'cloudroom') return 'cloudroom';
  throw new HeirSwarmError(`Unknown HEIR_SWARM_RUNTIME "${v}". Use bothq or cloudroom.`, 'runtime');
}

export interface LlmConfig {
  baseUrl: string;
  apiKeyEnv: string;
  model: string;
  /** Present only in memory for the request. Never log this. */
  apiKey: string;
  allowNonOllama: boolean;
}

export function loadLlmConfig(env: NodeJS.ProcessEnv): LlmConfig {
  const baseUrl = (env.OLLAMA_BASE_URL || DEFAULT_OLLAMA_BASE_URL).replace(/\/$/, '');
  const apiKeyEnv = (env.HEIR_LLM_API_KEY_ENV || 'OLLAMA_API_KEY').trim() || 'OLLAMA_API_KEY';
  const model = (env.HEIR_LLM_MODEL || DEFAULT_HEIR_MODEL).trim() || DEFAULT_HEIR_MODEL;
  const allowNonOllama = env.HEIR_LLM_ALLOW_NON_OLLAMA === '1';
  if (!allowNonOllama && /api\.x\.ai|api\.openai\.com|anthropic\.com|generativelanguage\.googleapis/i.test(baseUrl)) {
    throw new HeirSwarmError(
      'Persistent heir-swarm agents use Ollama Cloud DeepSeek. Set HEIR_LLM_ALLOW_NON_OLLAMA=1 only as an explicit opt-in to another OpenAI-compatible endpoint.',
      'llm_provider',
    );
  }
  if (!allowNonOllama && /^(grok|gpt-|claude|gemini)/i.test(model)) {
    throw new HeirSwarmError(
      `Model "${model}" is not the persistent heir-swarm default. Use ${DEFAULT_HEIR_MODEL} (or set HEIR_LLM_MODEL to an Ollama Cloud DeepSeek model).`,
      'llm_provider',
    );
  }
  return { baseUrl, apiKeyEnv, model, apiKey: env[apiKeyEnv] ?? '', allowNonOllama };
}

export interface SwarmConfig {
  inputPath: string;
  outputPath: string;
  concurrency: number;
  runtime: RuntimeName;
  env: NodeJS.ProcessEnv;
}

export function loadSwarmConfig(env: NodeJS.ProcessEnv = process.env): SwarmConfig {
  return {
    inputPath: env.HEIR_SWARM_INPUT?.trim() || DEFAULT_INPUT,
    outputPath: env.HEIR_SWARM_OUTPUT?.trim() || DEFAULT_OUTPUT,
    concurrency: positiveInt(env, 'HEIR_SWARM_CONCURRENCY', 2),
    runtime: runtimeName(env),
    env,
  };
}

/** Cloudroom starts at most half the CPUs at once; further sessions wait in its queue. */
export function cloudroomStartupLimit(cpuCount: number): number {
  return Math.max(1, Math.floor(cpuCount / 2));
}
