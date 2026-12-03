import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

// A fake Langfuse: records what the OTLP exporter posts.
const posts: { url?: string; auth?: string; body: Buffer }[] = [];
const fake = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => { posts.push({ url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks) }); res.writeHead(200); res.end(); });
});
await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
after(() => fake.close());

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-export-'));
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.DB_PATH = path.join(tmp, 'telemetry.db');
process.env.LANGFUSE_HOST = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/`;
process.env.LANGFUSE_PUBLIC_KEY = 'pk-test';
process.env.LANGFUSE_SECRET_KEY = 'sk-test';

const t = await import('../src/lib/telemetry.js');

test('with Langfuse keys set, a turn and its tool call reach Langfuse as one trace, and audit rows carry its id', async () => {
  assert.equal(t.tracingOn, true);
  const turn = t.startSpan('invoke_agent Scout', { 'gen_ai.operation.name': 'invoke_agent', 'langfuse.session.id': 'hq-b1-g1', 'session.id': 'hq-b1-g1', 'langfuse.observation.input': t.content({ api_key: 'sk-ABCDEFGHIJKLMNOPQRSTUV' }) });
  const tool = t.startSpan('execute_tool save_file', { 'gen_ai.tool.name': 'save_file' }, t.ctxOf(turn));
  t.endSpan(tool);
  t.audit({ userId: 'u1', botId: 'b1', actor: 'bot:b1', action: 'tool.call', target: 'save_file', span: tool });

  // The next bot's turn continues the same trace.
  const tp = t.traceparentOf(turn)!;
  assert.match(tp, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  const child = t.startSpan('invoke_agent Helper', {}, t.contextFrom(tp));
  assert.equal(child.spanContext().traceId, turn.spanContext().traceId);
  t.endSpan(child);
  t.endSpan(turn, new Error('engine down'));
  await t.flushTraces();

  assert.ok(posts.length >= 1, 'spans were posted');
  assert.equal(posts[0].url, '/api/public/otel/v1/traces');
  assert.equal(posts[0].auth, `Basic ${Buffer.from('pk-test:sk-test').toString('base64')}`);
  const sent = Buffer.concat(posts.map((p) => p.body)).toString('latin1');
  for (const s of ['invoke_agent Scout', 'execute_tool save_file', 'invoke_agent Helper', 'hq-b1-g1', 'bot-hq', 'engine down']) assert.ok(sent.includes(s), `posted spans include ${s}`);
  assert.ok(!sent.includes('sk-ABCDEFGHIJKLMNOPQRSTUV'), 'secrets never leave the box');

  const row = t.listAudit('u1')[0];
  assert.equal(row.traceId, turn.spanContext().traceId);
});
