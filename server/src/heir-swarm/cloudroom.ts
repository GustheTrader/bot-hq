/**
 * Cloudroom / ACP session client. This file does not read or change Cloudroom config.
 * A person points it at a core later with CLOUDROOM_CORE_URL and CLOUDROOM_TOKEN.
 *
 * Paths are the adapter contract (confirm them against the core you run):
 *   POST /v1/sessions
 *   POST /v1/sessions/:id/children
 *   POST /v1/sessions/:id/prompt
 *   GET  /v1/sessions/:id
 *   POST /v1/sessions/:id/close
 *   POST /v1/sessions/:id/sleep
 */

import os from 'node:os';
import { cloudroomStartupLimit } from './config.js';
import { HeirSwarmError } from './safety.js';
import type { SwarmRuntime } from './runtime.js';

export const CLOUDROOM_HARNESSES = ['pi', 'codex', 'claude-code', 'acp-grok'] as const;
export type CloudroomHarness = (typeof CLOUDROOM_HARNESSES)[number];

export interface CloudroomSession {
  id: string;
  status: string;
}

export interface CloudroomClient {
  createSession(input: { harness: string; title: string; role?: 'coordinator' | 'worker' }): Promise<CloudroomSession>;
  createChildSession(parentId: string, input: { harness: string; title: string }): Promise<CloudroomSession>;
  sendPrompt(sessionId: string, prompt: string): Promise<{ messageId: string }>;
  awaitResult(sessionId: string, opts?: { timeoutMs?: number }): Promise<{ text: string; status: string }>;
  closeSession(sessionId: string): Promise<void>;
  sleepSession(sessionId: string): Promise<void>;
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

function sessionPath(id: string, suffix = ''): string {
  return `/v1/sessions/${encodeURIComponent(id)}${suffix}`;
}

export function createHttpCloudroomClient(env: NodeJS.ProcessEnv, fetchImpl?: FetchLike): CloudroomClient {
  const baseUrl = (env.CLOUDROOM_CORE_URL ?? '').trim().replace(/\/$/, '');
  const token = env.CLOUDROOM_TOKEN ?? '';
  if (!baseUrl) throw new HeirSwarmError('CLOUDROOM_CORE_URL is not set.', 'cloudroom_config');
  if (!token) throw new HeirSwarmError('CLOUDROOM_TOKEN is not set.', 'cloudroom_config');
  const doFetch: FetchLike = fetchImpl ?? (async (url, init) => {
    const res = await fetch(url, init);
    return { ok: res.ok, status: res.status, text: () => res.text() };
  });

  async function call(method: string, pathname: string, body?: unknown): Promise<unknown> {
    let res: { ok: boolean; status: number; text(): Promise<string> };
    try {
      res = await doFetch(`${baseUrl}${pathname}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new HeirSwarmError('Cloudroom request failed (network).', 'cloudroom_network');
    }
    if (!res.ok) throw new HeirSwarmError(`Cloudroom request failed (${res.status}).`, 'cloudroom_http');
    const text = await res.text();
    if (!text) return {};
    try { return JSON.parse(text); } catch { throw new HeirSwarmError('Cloudroom response was not JSON.', 'cloudroom_parse'); }
  }

  const asSession = (body: unknown): CloudroomSession => {
    const id = (body as { id?: unknown })?.id;
    if (typeof id !== 'string' || !id) throw new HeirSwarmError('Cloudroom session response had no id.', 'cloudroom_parse');
    return { id, status: String((body as { status?: unknown })?.status ?? 'queued') };
  };

  return {
    async createSession(input) { return asSession(await call('POST', '/v1/sessions', input)); },
    async createChildSession(parentId, input) { return asSession(await call('POST', sessionPath(parentId, '/children'), input)); },
    async sendPrompt(sessionId, prompt) {
      const body = await call('POST', sessionPath(sessionId, '/prompt'), { prompt }) as { id?: string; messageId?: string };
      return { messageId: String(body.messageId ?? body.id ?? '') };
    },
    async awaitResult(sessionId) {
      const body = await call('GET', sessionPath(sessionId)) as { status?: string; result?: unknown; text?: unknown };
      const text = typeof body.text === 'string' ? body.text : typeof body.result === 'string' ? body.result : '';
      return { text, status: String(body.status ?? '') };
    },
    async closeSession(sessionId) { await call('POST', sessionPath(sessionId, '/close'), {}); },
    async sleepSession(sessionId) { await call('POST', sessionPath(sessionId, '/sleep'), {}); },
  };
}

export function cloudroomHarness(env: NodeJS.ProcessEnv): CloudroomHarness {
  const name = (env.CLOUDROOM_HARNESS ?? 'pi').trim().toLowerCase();
  if ((CLOUDROOM_HARNESSES as readonly string[]).includes(name)) return name as CloudroomHarness;
  throw new HeirSwarmError(`Unknown CLOUDROOM_HARNESS "${name}". Use ${CLOUDROOM_HARNESSES.join(', ')}.`, 'cloudroom_harness');
}

/**
 * One coordinator session, then a child session per case. The child result is the worker text.
 * Startup parallelism defaults to half the CPUs, which is Cloudroom's own startup concurrency.
 */
export function createCloudroomRuntime(client: CloudroomClient, opts: { harness: string; maxParallel?: number; end?: 'close' | 'sleep' }): SwarmRuntime {
  const maxParallel = opts.maxParallel ?? cloudroomStartupLimit(os.cpus().length);
  const end = opts.end ?? 'close';
  let parent: Promise<CloudroomSession> | null = null;
  const parentSession = () => {
    parent ??= client.createSession({ harness: opts.harness, title: 'Heir coordinator', role: 'coordinator' });
    return parent;
  };
  return {
    name: 'cloudroom',
    parallelism(requested: number) { return Math.max(1, Math.min(requested, maxParallel)); },
    async dispatch(input) {
      const coordinator = await parentSession();
      const child = await client.createChildSession(coordinator.id, { harness: opts.harness, title: `Heir case ${input.caseId}` });
      try {
        await client.sendPrompt(child.id, input.prompt);
        const result = await client.awaitResult(child.id);
        if (!result.text.trim()) throw new HeirSwarmError('Cloudroom session returned an empty result.', 'cloudroom_empty');
        return { ok: true, dispatchId: child.id, channel: 'cloudroom_session', raw: result.text };
      } finally {
        await client.closeSession(child.id);
      }
    },
    async finish() {
      if (!parent) return;
      const coordinator = await parent;
      if (end === 'sleep') await client.sleepSession(coordinator.id);
      else await client.closeSession(coordinator.id);
      parent = null;
    },
  };
}
