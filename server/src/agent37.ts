import { env } from './env.js';

/**
 * Agent37 sandboxes: a Linux box with a shell, a disk, and no screen. Bot HQ uses one as its *box* — the
 * machine `box.bash`/`box.writeFile` reach — while the per-bot screens stay wherever they already live.
 *
 * `sandbox.agent37.app` answers exec in a couple hundred ms and is the one to use per command; the control
 * plane at `api.agent37.com` is for lifecycle (start/stop) and takes seconds. Both take the same key, but
 * in different headers, so both are sent.
 */

const SANDBOX = 'https://sandbox.agent37.app';
const API = 'https://api.agent37.com';

/** Agent37 caps a single exec at 900 s and ~512 KB of output. */
export const EXEC_MAX_SECONDS = 900;
export const EXEC_OUTPUT_CAP = 512 * 1024;

export class Agent37Error extends Error {
  constructor(public status: number, public code: string | undefined, message: string, public body?: unknown) {
    super(message);
  }
}

async function call<T = any>(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  opts: { timeoutMs?: number } = {},
): Promise<T> {
  const key = env.agent37Key;
  if (!key) throw new Agent37Error(401, 'missing_key', 'AGENT37_API_KEY is not set');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 120_000);
  try {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'X-Agent37-Key': key,
        Authorization: `Bearer ${key}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = { raw: text };
    }
    if (!res.ok) {
      const err = json?.error;
      const msg = typeof err === 'string' ? err : (err?.message ?? `${res.status} ${res.statusText}`);
      throw new Agent37Error(res.status, err?.code ?? json?.code, `Agent37 ${method} ${path}: ${msg}`, json);
    }
    return json as T;
  } finally {
    clearTimeout(timer);
  }
}

const instanceBase = (id: string) => `https://${id}.agent37.app`;

/** The files API works on bytes, not JSON: same auth, raw body in or out. Returns the response body. */
async function raw(id: string, path: string, init: { method?: string; body?: BodyInit; timeoutMs?: number } = {}): Promise<Uint8Array> {
  const key = env.agent37Key;
  if (!key) throw new Agent37Error(401, 'missing_key', 'AGENT37_API_KEY is not set');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), init.timeoutMs ?? 120_000);
  try {
    const res = await fetch(`${instanceBase(id)}${path}`, {
      method: init.method ?? 'GET',
      headers: { 'X-Agent37-Key': key, ...(init.body !== undefined ? { 'Content-Type': 'application/octet-stream' } : {}) },
      body: init.body,
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Agent37Error(res.status, undefined, `Agent37 ${init.method ?? 'GET'} ${path}: ${res.status} ${text.slice(0, 200)}`);
    }
    // Read the body before the timer is cleared, so a download that stalls halfway is still cut off.
    return new Uint8Array(await res.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

export interface ExecOptions {
  /** Seconds before Agent37 gives up on the command (capped at 900). */
  timeoutSec?: number;
  /** Unix user. The base image runs as `node`; `root` is allowed but its home is not on the persistent volume. */
  user?: string;
  /** Start it and return at once with a pid instead of waiting for it to finish. */
  background?: boolean;
}

export interface ExecResult {
  output: string;
  exit_code: number;
  /** True when the output hit Agent37's 512 KB cap, so `output` is a prefix. */
  truncated: boolean;
  pid?: number;
}

export interface Agent37Instance {
  id: string;
  status: string;
  name?: string;
  template?: string;
  url?: string;
  resources?: { cpu?: number; memory?: number; disk?: number };
  /** Our own key/value pairs, stored by Agent37 as given (we put the account id in `bothq_user`). */
  metadata?: Record<string, string>;
}

export interface CreateInstance {
  template?: string;
  name?: string;
  /** Stored by Agent37, never interpreted: who the box belongs to on our side. */
  metadata?: Record<string, string>;
  auto_sleep?: boolean;
  idle_timeout_seconds?: number;
}

/** Agent37 instance ids are a bare lowercase alphanumeric DNS label (10 characters today). */
export const isInstanceId = (id: string) => /^[a-z0-9]{6,40}$/.test(id);

const inst = (id: string) => `/v1/instances/${encodeURIComponent(id)}`;

export const agent37 = {
  /**
   * Run one command. stdout and stderr come back interleaved in `output`, as Orgo's bash does: Agent37 returns
   * them as two fields, so the command's stderr is sent into stdout on the box (`2>&1`), which keeps their order.
   */
  async exec(id: string, command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const timeoutSec = Math.min(Math.max(1, opts.timeoutSec ?? 60), EXEC_MAX_SECONDS);
    const r = await call<{ exit_code?: number; stdout?: string; stderr?: string; truncated?: boolean; pid?: number }>(
      SANDBOX,
      'POST',
      `${inst(id)}/exec`,
      {
        command: `{ ${command}\n} 2>&1`,
        ...((opts.user ?? env.agent37User) ? { user: opts.user ?? env.agent37User } : {}),
        timeout_seconds: timeoutSec,
        ...(opts.background ? { background: true } : {}),
      },
      // Give the HTTP call a little more room than the command itself.
      { timeoutMs: (timeoutSec + 20) * 1000 },
    );
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    return {
      output: r.truncated ? `${out}\n[agent37: output truncated at ${EXEC_OUTPUT_CAP} bytes]` : out,
      exit_code: typeof r.exit_code === 'number' ? r.exit_code : 0,
      truncated: Boolean(r.truncated),
      pid: r.pid,
    };
  },

  getInstance: (id: string) => call<Agent37Instance>(API, 'GET', inst(id)),
  /** Every instance in our workspace (GET /v1/instances); the answer is a list, or an object holding one. */
  async listInstances(): Promise<Agent37Instance[]> {
    const r = await call<any>(API, 'GET', '/v1/instances');
    const list = Array.isArray(r) ? r : (r?.data ?? r?.instances ?? []);
    return Array.isArray(list) ? list : [];
  },
  /** Create an instance (POST /v1/instances). Agent37 answers 201 once it is running; the id is its DNS label. */
  createInstance: (body: CreateInstance) => call<Agent37Instance>(API, 'POST', '/v1/instances', body, { timeoutMs: 300_000 }),
  start: (id: string) => call<Agent37Instance>(API, 'POST', `${inst(id)}/start`, {}, { timeoutMs: 180_000 }),
  stop: (id: string) => call<Agent37Instance>(API, 'POST', `${inst(id)}/stop`, {}),
  restart: (id: string) => call<Agent37Instance>(API, 'POST', `${inst(id)}/restart`, {}, { timeoutMs: 180_000 }),

  /** Files endpoints exist on agent templates (`agent37-hermes`), not on `agent37-base`. */
  hasFilesApi: () => env.agent37FilesApi,

  /** Read a file's bytes. No 512 KB exec cap, so this is the path for anything large. */
  async fileContent(id: string, file: string): Promise<Uint8Array> {
    return raw(id, `/v1/files/content?path=${encodeURIComponent(file)}`);
  },

  /** Write a file's exact bytes (create or overwrite). Parent directories are created for you. */
  async putFileContent(id: string, file: string, body: Uint8Array | Buffer | string): Promise<void> {
    await raw(id, `/v1/files/content?path=${encodeURIComponent(file)}`, { method: 'PUT', body: body as BodyInit });
  },

  /** `wss://` origin for a port on the instance, for anything that needs its own socket. */
  portUrl: (id: string, port: number) => `https://${id}-${port}.agent37.app`,
};

export type Agent37 = typeof agent37;
