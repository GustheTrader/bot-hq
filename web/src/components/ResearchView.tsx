import { useCallback, useEffect, useState } from 'react';
import { researchApi, type ResearchRun, type ResearchStatus, type RunDetail, type RunStatus } from '../lib/researchApi';
import { displayName, useStore } from '../store';
import { Markdown } from './Markdown';
import { RsiPanel } from './RsiPanel';
import { relativeShort } from '../lib/time';
import '../styles/config.css';
import '../styles/research.css';

/** A finished run has no time left to show; its time limit only matters while it can still work. */
const FINISHED = new Set<RunStatus>(['done', 'failed', 'cancelled']);

const STATUS_TEXT: Record<ResearchRun['status'], string> = { queued: 'Queued', running: 'Running', waiting: 'Needs you', paused: 'Paused', done: 'Done', failed: 'Failed', cancelled: 'Cancelled' };
const pillClass = (s: ResearchRun['status']) => (s === 'running' || s === 'queued' ? 'is-working' : s === 'failed' || s === 'waiting' ? 'is-needs' : '');
const TIME_LIMITS = [{ v: 0, t: 'No limit' }, { v: 30, t: '30 min' }, { v: 120, t: '2 hours' }, { v: 480, t: '8 hours' }, { v: 1440, t: '1 day' }, { v: 4320, t: '3 days' }];
const kTokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
const timeLeft = (at: number) => { const m = Math.max(0, Math.round((at - Date.now()) / 60_000)); return m >= 120 ? `${Math.round(m / 60)}h` : `${m}m`; };
const lines = (t: string) => t.split('\n').map((x) => x.trim()).filter(Boolean);

/** A run waiting on a person: approve (or edit) its plan, or give it more budget. */
function WaitingPanel({ detail, onDone, onError }: { detail: RunDetail; onDone: () => void; onError: (m: string) => void }) {
  const { run, plan } = detail;
  const [papers, setPapers] = useState((plan?.paper_queries ?? []).join('\n'));
  const [web, setWeb] = useState((plan?.web_queries ?? []).join('\n'));
  const [busy, setBusy] = useState(false);
  const go = async (f: () => Promise<unknown>) => {
    setBusy(true);
    try { await f(); onDone(); } catch (e) { onError((e as Error).message); } finally { setBusy(false); }
  };
  if (run.waiting === 'plan') {
    return (
      <div className="research-wait">
        <strong>Approve the plan</strong>
        {plan?.sub_questions?.length ? <ul className="research-wait__subq">{plan.sub_questions.map((q) => <li key={q}>{q}</li>)}</ul> : null}
        <label>Paper searches, one per line<textarea rows={4} value={papers} onChange={(e) => setPapers(e.target.value)} /></label>
        <label>Web searches, one per line<textarea rows={2} value={web} onChange={(e) => setWeb(e.target.value)} /></label>
        <div className="research-wait__row">
          <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void go(() => researchApi.approve(run.id, { paper_queries: lines(papers), web_queries: lines(web) }))}>Approve and search</button>
        </div>
      </div>
    );
  }
  return (
    <div className="research-wait">
      <strong>Out of budget</strong>
      <div className="research-wait__row">
        <button type="button" className="btn" disabled={busy} onClick={() => void go(() => researchApi.extend(run.id, { tokens: 200_000 }))}>+200k tokens</button>
        <button type="button" className="btn" disabled={busy} onClick={() => void go(() => researchApi.extend(run.id, { calls: 20 }))}>+20 calls</button>
        {run.deadline_at && <button type="button" className="btn" disabled={busy} onClick={() => void go(() => researchApi.extend(run.id, { minutes: 60 }))}>+1 hour</button>}
        <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void go(() => researchApi.act(run.id, 'finish'))}>Write the report now</button>
      </div>
    </div>
  );
}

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
  const [rounds, setRounds] = useState(1);
  const [minutes, setMinutes] = useState(0);
  const [approvePlan, setApprovePlan] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadRuns = useCallback(() => researchApi.runs().then((r) => setRuns(r.runs)).catch((e) => setError(e.message)), []);
  useEffect(() => { researchApi.status().then(setStatus).catch((e) => setError(e.message)); }, []);
  useEffect(() => { if (status?.allowed) void loadRuns(); }, [status?.allowed, loadRuns]);
  useEffect(() => {
    // Pick a bot, and pick again if the chosen one is gone from the roster.
    if (botId && bots.some((b) => b.id === botId)) return;
    setBotId(bots.length ? (bots.find((b) => b.isPrimary) ?? bots[0])!.id : '');
  }, [bots, botId]);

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
      const { run } = await researchApi.start(botId, question.trim(), { budget, rounds, minutes: minutes || undefined, approvePlan });
      setQuestion(''); setOpenId(run.id); await loadRuns();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const act = async (id: string, action: 'cancel' | 'pause' | 'resume' | 'finish') => {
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
              <label title="Each extra round searches again for what the last one left open">Rounds <select value={rounds} onChange={(e) => setRounds(Number(e.target.value))}>{[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n}</option>)}</select></label>
              <label title="When it passes, the run stops searching and writes up what it has">Time <select value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>{TIME_LIMITS.map((o) => <option key={o.v} value={o.v}>{o.t}</option>)}</select></label>
              <label className="research-new__check"><input type="checkbox" checked={approvePlan} onChange={(e) => setApprovePlan(e.target.checked)} /> Approve plan first</label>
              <button type="button" className="btn btn--primary" onClick={() => void start()} disabled={busy || question.trim().length < 8 || !botId}>{busy ? 'Starting…' : 'Start research'}</button>
            </div>
            <p className="research-new__hint">The report is saved to the bot’s Library under research/ and handed to you as a card in Review. Runs keep going after a restart, for as long as their budget and time allow.</p>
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
                        <span>{r.used_calls}/{r.budget_calls} calls · {kTokens(r.used_tokens)} tokens{r.max_rounds > 1 ? ` · round ${r.round}/${r.max_rounds}` : ''} · {relativeShort(r.created_at)}</span>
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
                  {(run.status === 'queued' || run.status === 'running') && detail.steps.some((s) => s.kind === 'read') && !detail.steps.some((s) => s.kind === 'principles') && <button type="button" className="link-btn" onClick={() => void act(run.id, 'finish')}>Write it now</button>}
                  {(run.status === 'queued' || run.status === 'running' || run.status === 'paused' || run.status === 'waiting') && <button type="button" className="link-btn" onClick={() => void act(run.id, 'cancel')}>Cancel</button>}
                </span>
              </div>
              {run.error && <div className={run.status === 'waiting' ? 'research-view__note' : 'research-view__error'}>{run.error}</div>}
              {run.status === 'waiting' && <WaitingPanel key={`${run.id}-${run.waiting}`} detail={detail} onError={setError} onDone={() => { void loadRuns(); void researchApi.run(run.id).then(setDetail); }} />}
              <p className="research-detail__budget">
                {run.used_calls}/{run.budget_calls} source calls · {kTokens(run.used_tokens)}/{kTokens(run.max_tokens)} tokens
                {run.max_rounds > 1 && ` · round ${run.round} of ${run.max_rounds}`}
                {run.deadline_at && !FINISHED.has(run.status) && ` · ${run.deadline_at > Date.now() ? `${timeLeft(run.deadline_at)} left` : 'time is up'}`}
              </p>
              <ol className="research-steps">
                {detail.steps.map((s) => (
                  <li key={s.seq} className={`is-${s.status}`}>
                    <span className="research-steps__dot" aria-hidden />
                    <span>{s.label}</span>
                    {s.status === 'running' && <span className="research-steps__note">working…</span>}
                    {s.status === 'skipped' && <span className="research-steps__note">skipped</span>}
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

          <RsiPanel onError={setError} />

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
