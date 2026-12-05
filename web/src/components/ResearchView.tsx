import { useCallback, useEffect, useState } from 'react';
import { researchApi, type ResearchRun, type ResearchStatus, type RunDetail } from '../lib/researchApi';
import { displayName, useStore } from '../store';
import { Markdown } from './Markdown';
import { relativeShort } from '../lib/time';
import '../styles/config.css';
import '../styles/research.css';

const STATUS_TEXT: Record<ResearchRun['status'], string> = { queued: 'Queued', running: 'Running', paused: 'Paused', done: 'Done', failed: 'Failed', cancelled: 'Cancelled' };
const pillClass = (s: ResearchRun['status']) => (s === 'running' || s === 'queued' ? 'is-working' : s === 'failed' ? 'is-needs' : '');

/**
 * Research Lab: deep research runs that plan, search papers (Consensus, Firecrawl Research Index) and the web, read
 * the best sources, and write a report where every finding cites its sources. Runs are saved after every step, so
 * they go on after a restart. Reports land in the bot's Library (research/) and as a card in Review on the board.
 */
export function ResearchView() {
  const bots = useStore((s) => s.bots).filter((b) => b.kind !== 'team');
  const [status, setStatus] = useState<ResearchStatus | null>(null);
  const [runs, setRuns] = useState<ResearchRun[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [question, setQuestion] = useState('');
  const [botId, setBotId] = useState<string>('');
  const [budget, setBudget] = useState(30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadRuns = useCallback(() => researchApi.runs().then((r) => setRuns(r.runs)).catch((e) => setError(e.message)), []);
  useEffect(() => { researchApi.status().then(setStatus).catch((e) => setError(e.message)); }, []);
  useEffect(() => { if (status?.allowed) void loadRuns(); }, [status?.allowed, loadRuns]);
  useEffect(() => { if (!botId && bots.length) setBotId((bots.find((b) => b.isPrimary) ?? bots[0])!.id); }, [bots, botId]);

  // Follow the open run, and the list, while anything is going.
  const going = runs.some((r) => r.status === 'queued' || r.status === 'running');
  useEffect(() => {
    if (!openId) { setDetail(null); return; }
    let live = true;
    const tick = () => researchApi.run(openId).then((d) => { if (live) setDetail(d); }).catch(() => {});
    void tick();
    const t = setInterval(tick, 3000);
    return () => { live = false; clearInterval(t); };
  }, [openId]);
  useEffect(() => {
    if (!going) return;
    const t = setInterval(() => void loadRuns(), 4000);
    return () => clearInterval(t);
  }, [going, loadRuns]);

  const start = async () => {
    if (!question.trim() || !botId) return;
    setBusy(true); setError(null);
    try {
      const { run } = await researchApi.start(botId, question.trim(), budget);
      setQuestion(''); setOpenId(run.id); await loadRuns();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const act = async (id: string, action: 'cancel' | 'pause' | 'resume') => {
    setError(null);
    try { await researchApi.act(id, action); await loadRuns(); if (openId === id) setDetail(await researchApi.run(id)); }
    catch (e) { setError((e as Error).message); }
  };

  if (status && !status.allowed) {
    return (
      <main className="chat tasks-view research-view">
        <div className="tasks-empty"><h2 className="tasks-empty__title">Research Lab</h2><p className="tasks-empty__sub">The Research Lab is not available on this account.</p></div>
      </main>
    );
  }

  const run = detail?.run;
  return (
    <main className="chat tasks-view research-view">
      <header className="tasks-view__header">
        <h1 className="tasks-view__title">Research Lab</h1>
        <span className="hq-view__summary">
          {status?.sources && (
            <span className="research-view__sources">
              Papers: {status.sources.consensus ? 'Consensus + Research Index' : 'Research Index (free)'} · Web: {status.sources.firecrawl ? 'Firecrawl' : 'off'}
            </span>
          )}
        </span>
      </header>
      <div className="tasks-view__scroll">
        <div className="tasks-view__inner research-view__inner">
          <section className="research-new panel-card">
            <label className="research-new__label" htmlFor="research-q">Research question</label>
            <textarea id="research-q" className="research-new__q" rows={3} value={question} maxLength={1000}
              placeholder="e.g. Does intermittent fasting improve insulin sensitivity in adults with type 2 diabetes?"
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void start(); }} />
            <div className="research-new__row">
              <label>Bot <select value={botId} onChange={(e) => setBotId(e.target.value)}>{bots.map((b) => <option key={b.id} value={b.id}>{displayName(b)}</option>)}</select></label>
              <label title="Most paper, web and reading calls this run may make">Budget <input type="number" min={5} max={200} value={budget} onChange={(e) => setBudget(Number(e.target.value) || 30)} /> calls</label>
              <button type="button" className="btn btn--primary" onClick={() => void start()} disabled={busy || question.trim().length < 8 || !botId}>{busy ? 'Starting…' : 'Start research'}</button>
            </div>
            <p className="research-new__hint">The report is saved to the bot’s Library under research/ and handed to you as a card in Review. Runs keep going after a restart.</p>
          </section>
          {error && <div className="research-view__error" role="alert">{error}</div>}

          <section>
            <div className="section-label">Runs</div>
            {runs.length === 0 ? <p className="research-view__empty">No research runs yet.</p> : (
              <ul className="research-runs">
                {runs.map((r) => (
                  <li key={r.id}>
                    <button type="button" className={`research-runs__item${openId === r.id ? ' is-open' : ''}`} onClick={() => setOpenId(openId === r.id ? null : r.id)} aria-expanded={openId === r.id}>
                      <span className="research-runs__q">{r.question}</span>
                      <span className="research-runs__meta">
                        <span className={`hq-view__pill ${pillClass(r.status)}`}>{STATUS_TEXT[r.status]}</span>
                        <span>{r.used_calls}/{r.budget_calls} calls · {relativeShort(r.created_at)}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {run && detail && (
            <section className="research-detail panel-card" aria-live="polite">
              <div className="research-detail__head">
                <h2>{run.question}</h2>
                <span className="research-detail__actions">
                  {(run.status === 'queued' || run.status === 'running') && <button type="button" className="link-btn" onClick={() => void act(run.id, 'pause')}>Pause</button>}
                  {(run.status === 'paused' || run.status === 'failed') && <button type="button" className="link-btn" onClick={() => void act(run.id, 'resume')}>{run.status === 'failed' ? 'Retry' : 'Resume'}</button>}
                  {(run.status === 'queued' || run.status === 'running' || run.status === 'paused') && <button type="button" className="link-btn" onClick={() => void act(run.id, 'cancel')}>Cancel</button>}
                </span>
              </div>
              {run.error && <div className="research-view__error">{run.error}</div>}
              <ol className="research-steps">
                {detail.steps.map((s) => (
                  <li key={s.seq} className={`is-${s.status}`}>
                    <span className="research-steps__dot" aria-hidden />
                    <span>{s.label}</span>
                    {s.status === 'running' && <span className="research-steps__note">working…</span>}
                    {s.error && s.status !== 'done' && <span className="research-steps__note">{s.error}</span>}
                  </li>
                ))}
              </ol>
              {detail.checks && (
                <p className="research-detail__checks">
                  {detail.checks.cited} of {detail.checks.evidence} sources cited
                  {detail.checks.unknown > 0 && ` · ${detail.checks.unknown} made-up citation${detail.checks.unknown === 1 ? '' : 's'} removed`}
                  {detail.checks.uncitedSentences > 0 && ` · ${detail.checks.uncitedSentences} finding${detail.checks.uncitedSentences === 1 ? '' : 's'} without a source`}
                  {run.report_path && ` · saved to ${run.report_path}`}
                </p>
              )}
              {detail.report && <div className="research-detail__report"><Markdown text={detail.report} /></div>}
              {!detail.report && detail.evidence.length > 0 && (
                <details className="research-detail__evidence">
                  <summary>{detail.evidence.length} sources so far</summary>
                  <ul>{detail.evidence.map((e) => <li key={e.eid}><strong>[{e.eid}]</strong> {e.url ? <a href={e.url} target="_blank" rel="noreferrer noopener">{e.title}</a> : e.title}{e.meta && <span className="research-runs__meta"> · {e.meta}</span>}</li>)}</ul>
                </details>
              )}
            </section>
          )}

          {status && status.usage.length > 0 && (
            <section>
              <div className="section-label">Source calls, last 30 days</div>
              <p className="research-view__usage">{status.usage.map((u) => `${u.source}: ${u.calls}${u.credits ? ` (${u.credits} credits)` : ''}${u.failed ? `, ${u.failed} failed` : ''}`).join(' · ')}</p>
            </section>
          )}
        </div>
      </div>
    </main>
  );
}
