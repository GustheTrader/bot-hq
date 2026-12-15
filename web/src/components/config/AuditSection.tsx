import { useCallback, useEffect, useState } from 'react';
import { configApi, type AuditRow } from '../../lib/configApi';
import { relativeShort } from '../../lib/time';
import { useStore } from '../../store';

/** Filters map to action prefixes on the server (see server/src/lib/telemetry.ts). */
const KINDS: { id: string; label: string }[] = [
  { id: '', label: 'All' },
  { id: 'turn', label: 'Runs' },
  { id: 'tool', label: 'Tools' },
  { id: 'approval', label: 'Approvals' },
  { id: 'harness', label: 'Harness' },
  { id: 'bot', label: 'Bot messages' },
  { id: 'subagent', label: 'Subagents' },
  { id: 'grok', label: 'Grok jobs' },
];

const ACTION_TEXT: Record<string, string> = {
  'turn.start': 'Run started',
  'turn.end': 'Run ended',
  'tool.call': 'Tool call',
  'tool.blocked': 'Tool blocked',
  'approval.request': 'Asked for approval',
  'approval.decision': 'Approval answered',
  'harness.permission': 'Harness permission',
  'bot.message': 'Message to bot',
  'subagent.create': 'Subagent started',
  'subagent.delete': 'Subagent stopped',
  'grok.job': 'Grok Bot job',
};

const BAD = new Set(['error', 'failed', 'denied', 'deny', 'expired', 'interrupted', 'cancelled']);
const PAGE = 100;

/**
 * Settings → Activity log: the signed-in user's audit rows, newest first, filterable by bot and kind.
 * Each row links to its trace when tracing is on and TELEMETRY_TRACE_URL is set.
 */
export function AuditSection() {
  const bots = useStore((s) => s.bots);
  const botName = (id: string | null) => (id ? bots.find((b) => b.id === id)?.name ?? id : '—');
  const [botId, setBotId] = useState('');
  const [kind, setKind] = useState('');
  const [rows, setRows] = useState<AuditRow[]>([]);
  const [more, setMore] = useState(false);
  const [tracing, setTracing] = useState<{ on: boolean; url: string | null }>({ on: false, url: null });
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');

  const load = useCallback(async (before?: number) => {
    if (!before) setState('loading');
    try {
      const page = await configApi.audit({ botId, action: kind, before, limit: PAGE });
      setRows((prev) => (before ? [...prev, ...page.rows] : page.rows));
      setMore(page.rows.length === PAGE);
      setTracing({ on: page.tracing, url: page.traceUrl });
      setState('ready');
    } catch {
      setState('error');
    }
  }, [botId, kind]);
  useEffect(() => { void load(); }, [load]);

  const traceLink = (id: string | null) => (id && tracing.url ? `${tracing.url.replace(/\/+$/, '')}/${id}` : null);

  return (
    <>
      <section className="cfg-section">
        <div className="cfg-card">
          <div className="cfg-row">
            <span className={`cfg-chip${tracing.on ? '' : ' cfg-chip--muted'}`}>{tracing.on ? 'Tracing on' : 'Tracing off'}</span>
            <span>
              {tracing.on
                ? 'Each run is also sent as a trace, with every tool call and approval inside it.'
                : 'This log is always kept. Detailed traces start once Langfuse (or another OpenTelemetry backend) is set in the server’s .env: see docs/TELEMETRY.md.'}
            </span>
          </div>
          <div className="cfg-row">
            <select className="text-input" value={botId} onChange={(e) => setBotId(e.target.value)} aria-label="Bot">
              <option value="">All bots</option>
              {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
            <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => void load()}>Refresh</button>
          </div>
          <div className="cfg-seg" role="tablist" aria-label="Kind">
            {KINDS.map((k) => (
              <button key={k.id} type="button" role="tab" aria-selected={kind === k.id} className={kind === k.id ? 'is-active' : ''} onClick={() => setKind(k.id)}>{k.label}</button>
            ))}
          </div>
        </div>
      </section>

      <section className="cfg-section">
        {state === 'loading' && <div className="cfg-empty">Reading the log…</div>}
        {state === 'error' && (
          <div className="cfg-card"><div className="cfg-empty cfg-empty--flat">
            Couldn’t read the log. <button type="button" className="link-btn link-btn--small" onClick={() => void load()}>Try again</button>
          </div></div>
        )}
        {state === 'ready' && rows.length === 0 && <div className="cfg-empty">Nothing recorded yet for this filter.</div>}
        {state === 'ready' && rows.length > 0 && (
          <div className="cfg-card">
            {rows.map((r) => {
              const link = traceLink(r.traceId);
              return (
                <div className="cfg-row" key={r.id} title={new Date(r.at).toLocaleString()}>
                  <span className="cfg-chip cfg-chip--muted">{relativeShort(r.at)}</span>
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <strong>{ACTION_TEXT[r.action] ?? r.action}</strong>
                    {r.target ? <> · <code className="cfg-code">{r.target}</code></> : null}
                    {' · '}{botName(r.botId)}
                    {r.actor !== 'system' && <span className="cfg-code"> · by {r.actor.startsWith('bot:') ? botName(r.actor.slice(4)) : r.actor}</span>}
                    {r.detail != null && (
                      <details><summary className="cfg-code">Details</summary><pre className="cfg-code" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(r.detail, null, 2)}</pre></details>
                    )}
                  </span>
                  {r.outcome && <span className={`cfg-chip${BAD.has(r.outcome) ? ' cfg-chip--danger' : ''}`}>{r.outcome}</span>}
                  {link && <a className="link-btn link-btn--small" href={link} target="_blank" rel="noreferrer">Trace</a>}
                </div>
              );
            })}
          </div>
        )}
        {state === 'ready' && more && (
          <button type="button" className="cfg-btn cfg-btn--secondary" style={{ alignSelf: 'center' }} onClick={() => void load(rows[rows.length - 1]?.id)}>Older</button>
        )}
      </section>
    </>
  );
}
