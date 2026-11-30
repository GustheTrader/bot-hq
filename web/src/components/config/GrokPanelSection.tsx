import { useCallback, useEffect, useState } from 'react';
import { configApi, type GrokPanel } from '../../lib/configApi';
import { relativeShort } from '../../lib/time';

const when = (ms: number | null) => (ms ? new Date(ms).toLocaleString() : '—');
const ms = (v: number | null) => (v && v > 0 ? `${(v / 1000).toFixed(1)}s` : '—');

/**
 * Settings → Grok Bot bridge: a read-only transcript of the bridge, for the person who owns it.
 * It shows what is actually recorded — job brief, reply, callback deliveries, request log — and says
 * plainly where the record is thinner than a trace (no per-step log, messages not linked to a job).
 */
export function GrokPanelSection() {
  const [data, setData] = useState<GrokPanel | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'forbidden' | 'missing' | 'error'>('loading');

  const load = useCallback(async () => {
    try {
      setData(await configApi.grokPanel());
      setState('ready');
    } catch (e) {
      const status = (e as { status?: number }).status;
      setState(status === 403 ? 'forbidden' : status === 404 ? 'missing' : 'error');
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (state === 'loading') return <section className="cfg-section"><div className="cfg-empty">Reading the bridge log…</div></section>;
  if (state === 'forbidden') {
    return (
      <section className="cfg-section">
        <div className="cfg-card"><div className="cfg-empty cfg-empty--flat">
          This panel is for the owner of the Grok Bot bridge only. Nothing about it is shown to other accounts.
        </div></div>
      </section>
    );
  }
  if (state === 'missing') return <section className="cfg-section"><div className="cfg-card"><div className="cfg-empty cfg-empty--flat">The Grok Bot bridge is not configured on this server.</div></div></section>;
  if (state === 'error' || !data) {
    return (
      <section className="cfg-section">
        <div className="cfg-card"><div className="cfg-empty cfg-empty--flat">
          Couldn’t read the bridge log. <button type="button" className="link-btn link-btn--small" onClick={() => void load()}>Try again</button>
        </div></div>
      </section>
    );
  }

  return (
    <>
      <section className="cfg-section">
        <div className="cfg-section__label">What this shows, and what it cannot</div>
        <div className="cfg-card">
          <div className="cfg-row"><span className="cfg-chip cfg-chip--muted">Read-only</span><span>No keys, no hashes, no client IPs beyond a masked prefix.</span></div>
          <div className="cfg-row"><span className="cfg-chip cfg-chip--muted">Steps</span><span>{data.limitations.stepTrace}</span></div>
          <div className="cfg-row"><span className="cfg-chip cfg-chip--muted">Messages</span><span>{data.limitations.messageLink}</span></div>
          <div className="cfg-row"><span className="cfg-chip cfg-chip--muted">Callbacks</span><span>{data.limitations.callbacks}</span></div>
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Jobs{data.counts.jobs !== data.totals.jobs ? ` (latest ${data.counts.jobs} of ${data.totals.jobs})` : ` (${data.totals.jobs})`}</div>
        {data.jobs.length === 0 ? (
          <div className="cfg-card"><div className="cfg-empty cfg-empty--flat">No bridge jobs have been run on this server yet.</div></div>
        ) : (
          <div className="cfg-list">
            {data.jobs.map((j) => (
              <div className="cfg-card" key={j.id}>
                <div className="cfg-row">
                  <strong>{j.title}</strong>
                  <span className="cfg-chip">{j.status}</span>
                  <span className="cfg-chip cfg-chip--muted">{j.steps} steps · {ms(j.finished_at && j.started_at ? j.finished_at - j.started_at : null)}</span>
                </div>
                <div className="cfg-row"><span className="cfg-chip cfg-chip--muted">Asked</span><span>{when(j.created_at)} · {j.bot_id} · {j.source_ref}</span></div>
                <details>
                  <summary>Brief</summary>
                  <pre className="cfg-code">{j.brief}{j.briefCut ? '\n…cut at 4000 characters' : ''}</pre>
                </details>
                <div className="cfg-row"><span className="cfg-chip cfg-chip--muted">Reply</span><span>{j.final_reply || (j.status === 'needs_input' ? 'Waiting on a question' : '—')}</span></div>
                {j.end_reason && <div className="cfg-row"><span className="cfg-chip cfg-chip--muted">Ended</span><span>{j.end_reason}</span></div>}
                {j.callbacks.length > 0 && (
                  <div className="cfg-row"><span className="cfg-chip cfg-chip--muted">Callbacks</span>
                    <span>{j.callbacks.map((cb) => `${cb.event}: ${cb.status}${cb.delivered_at ? ` (${relativeShort(cb.delivered_at)})` : ''}`).join(' · ')}</span>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Messages in the bot’s thread{data.counts.messages !== data.totals.messages ? ` (latest ${data.counts.messages} of ${data.totals.messages})` : ` (${data.totals.messages})`}</div>
        <div className="cfg-card">
          {data.messages.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">No messages have come in from Grok Bot.</div>
          ) : (
            data.messages.map((m) => {
              const flat = m.text.replace(/\s+/g, ' ');
              return (
                <div className="cfg-row" key={`${m.botId}-${m.generation}-${m.seq}`}>
                  <span className="cfg-chip cfg-chip--muted">{relativeShort(m.at)}</span>
                  {flat.length > 300 ? (
                    <details><summary>{flat.slice(0, 300)}…</summary><pre className="cfg-code">{m.text}{m.textCut ? '\n…cut at 2000 characters' : ''}</pre></details>
                  ) : (
                    <span>{flat}</span>
                  )}
                </div>
              );
            })
          )}
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Requests{data.counts.audit !== data.totals.audit ? ` (latest ${data.counts.audit} of ${data.totals.audit})` : ` (${data.totals.audit})`}</div>
        <div className="cfg-card">
          {data.audit.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">No bridge requests recorded.</div>
          ) : (
            data.audit.map((a, i) => (
              <div className="cfg-row" key={i}>
                <span className="cfg-chip cfg-chip--muted">{relativeShort(a.at)}</span>
                <span>{a.method} {a.route} → {a.status}{a.reason ? ` · ${a.reason}` : ''}{a.ip ? ` · ${a.ip}` : ''}</span>
              </div>
            ))
          )}
        </div>
      </section>
    </>
  );
}
