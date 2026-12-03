import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-'));
process.env.XAI_API_KEY = 'test'; process.env.COMPOSIO_API_KEY = 'test'; process.env.SESSION_SECRET = 'test'; process.env.COMPUTER_PROVIDER = 'local';
process.env.DB_PATH = path.join(tmp, 'telemetry.db');
delete process.env.LANGFUSE_HOST; delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT; delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;

const { db } = await import('../src/db.js');
const t = await import('../src/lib/telemetry.js');

test('with no exporter configured, tracing is off and spans are harmless no-ops', () => {
  assert.equal(t.tracingOn, false);
  const s = t.startSpan('invoke_agent x', { a: 1, b: undefined });
  t.endSpan(s, new Error('boom'));
  assert.equal(t.traceparentOf(s), undefined);
});

test('redact masks secret-looking keys and values, at any depth', () => {
  const r: any = t.redact({ api_key: 'abc', nested: { Authorization: 'Bearer x', note: 'key sk-ABCDEFGHIJKLMNOPQRST here' }, list: [{ password: 'p' }] });
  assert.equal(r.api_key, '[redacted]');
  assert.equal(r.nested.Authorization, '[redacted]');
  assert.equal(r.nested.note, 'key [redacted] here');
  assert.equal(r.list[0].password, '[redacted]');
});

test('content clips long text', () => {
  const out = t.content('x'.repeat(20_000))!;
  assert.ok(out.length < 9_000);
  assert.match(out, /more chars\]$/);
});

test('audit rows are written, scoped to their user, filtered and paged', () => {
  t.audit({ userId: 'u1', botId: 'b1', actor: 'user', action: 'turn.start', target: 'hermes' });
  t.audit({ userId: 'u1', botId: 'b1', actor: 'bot:b1', action: 'tool.call', target: 'save_file', outcome: 'done', detail: { token: 'secret' } });
  t.audit({ userId: 'u1', botId: 'b2', actor: 'bot:b2', action: 'tool.blocked', target: 'GMAIL_SEND', outcome: 'denied' });
  t.audit({ userId: 'u2', botId: 'b9', actor: 'user', action: 'turn.start' });

  const all = t.listAudit('u1');
  assert.equal(all.length, 3);
  assert.ok(all[0].id > all[1].id, 'newest first');
  assert.ok(all.every((r) => r.botId !== 'b9'), 'never another user\'s rows');

  assert.deepEqual(t.listAudit('u1', { botId: 'b2' }).map((r) => r.target), ['GMAIL_SEND']);
  assert.deepEqual(t.listAudit('u1', { action: 'tool' }).map((r) => r.action), ['tool.blocked', 'tool.call']);
  assert.equal(t.listAudit('u1', { before: all[0].id }).length, 2);

  const call = t.listAudit('u1', { action: 'tool.call' })[0];
  assert.deepEqual(call.detail, { token: '[redacted]' });
  assert.equal(call.traceId, null, 'no trace id when tracing is off');
});

test('a failed audit write never throws', () => {
  db.exec('ALTER TABLE audit_log RENAME TO audit_log_x');
  try {
    assert.doesNotThrow(() => t.audit({ actor: 'system', action: 'turn.end' }));
  } finally {
    db.exec('ALTER TABLE audit_log_x RENAME TO audit_log');
  }
});
