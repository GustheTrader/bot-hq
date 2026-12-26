import { useCallback, useEffect, useRef, useState } from 'react';
import { rsiApi, type ActiveProfile, type RsiDetail, type RsiExperiment, type RsiSuite } from '../lib/researchApi';
import { relativeShort } from '../lib/time';

const pct = (n: number) => `${Math.round(n * 100)}%`;
const STATUS: Record<RsiExperiment['status'], string> = { queued: 'Queued', running: 'Running', done: 'Done', failed: 'Failed', cancelled: 'Cancelled' };

const SUITES: Record<RsiSuite, { label: string; lead: (since: string) => string }> = {
  research: { label: 'Research reports', lead: (since) => `Research reports are written with this system prompt${since}.` },
  heirs: { label: 'Finding heirs (Lost Assets)', lead: (since) => `The Lost Assets CRM looks for owners’ heirs with this system prompt${since}. It is tested on invented families, never on real leads.` },
};

/**
 * Research Lab, level 4: self-improvement of the research profile (after QuantaCore's RSI lab). Experiments score
 * the profile on a frozen suite, try better system prompts, and check the winner on held-out tasks. A person reads
 * the result and promotes it; research runs write with the promoted profile from then on.
 */
export function RsiPanel({ onError }: { onError: (m: string | null) => void }) {
  const [suite, setSuite] = useState<RsiSuite>('research');
  const [suites, setSuites] = useState<RsiSuite[]>(['research']);
  const [active, setActive] = useState<ActiveProfile | null>(null);
  const [list, setList] = useState<RsiExperiment[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<RsiDetail | null>(null);
  const [rounds, setRounds] = useState(2);
  const [trials, setTrials] = useState(2);
  const [busy, setBusy] = useState(false);

  const wanted = useRef(suite);
  wanted.current = suite;
  const load = useCallback(async () => {
    try { const [p, l] = await Promise.all([rsiApi.profile(suite), rsiApi.list()]); if (wanted.current !== suite) return; setActive(p); setList(l.experiments); setSuites(l.suites); } catch (e) { onError((e as Error).message); }
  }, [onError, suite]);
  useEffect(() => { void load(); }, [load]);
  const going = list.some((e) => e.status === 'queued' || e.status === 'running');
  useEffect(() => {
    if (!going) return;
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [going, load]);
  useEffect(() => {
    if (!openId) { setDetail(null); return; }
    let live = true;
    const tick = () => rsiApi.get(openId).then((d) => { if (live) setDetail(d); }).catch(() => {});
    void tick();
    const t = setInterval(tick, 4000);
    return () => { live = false; clearInterval(t); };
  }, [openId]);

  const run = async (f: () => Promise<unknown>) => {
    setBusy(true); onError(null);
    try { await f(); await load(); if (openId) setDetail(await rsiApi.get(openId)); } catch (e) { onError((e as Error).message); } finally { setBusy(false); }
  };

  const shown = list.filter((x) => x.suite === suite);
  const r = detail?.result;
  const e = detail?.experiment;
  return (
    <section className="rsi">
      <div className="section-label">Self-improvement (RSI)</div>
      <div className="panel-card rsi__card">
        {suites.length > 1 && (
          <div className="research-new__row">
            <label>Improve <select value={suite} onChange={(ev) => { setActive(null); setOpenId(null); setSuite(ev.target.value as RsiSuite); }}>{suites.map((s) => <option key={s} value={s}>{SUITES[s].label}</option>)}</select></label>
          </div>
        )}
        <p className="rsi__lead">
          {SUITES[suite].lead(active?.id ? `, promoted ${relativeShort(active.since!)} ago` : ' (the base profile)')}
          An experiment tries better ones on a frozen task suite and keeps only real gains; you decide whether to promote the winner.
        </p>
        {active && <blockquote className="rsi__prompt">{active.profile.systemPrompt}</blockquote>}
        <div className="research-new__row">
          <label>Rounds <select value={rounds} onChange={(ev) => setRounds(Number(ev.target.value))}>{[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n}</option>)}</select></label>
          <label title="Trials per task, to measure noise">Trials <select value={trials} onChange={(ev) => setTrials(Number(ev.target.value))}>{[2, 3].map((n) => <option key={n} value={n}>{n}</option>)}</select></label>
          <button type="button" className="btn btn--primary" disabled={busy || going} onClick={() => void run(async () => { const { experiment } = await rsiApi.start({ rounds, trials, suite }); setOpenId(experiment.id); })}>Start experiment</button>
          {active?.id && <button type="button" className="btn" disabled={busy} onClick={() => void run(() => rsiApi.revert(suite))}>Back to the base profile</button>}
        </div>
      </div>

      {shown.length > 0 && (
        <ul className="research-runs">
          {shown.map((x) => (
            <li key={x.id}>
              <button type="button" className={`research-runs__item${openId === x.id ? ' is-open' : ''}`} onClick={() => setOpenId(openId === x.id ? null : x.id)} aria-expanded={openId === x.id}>
                <span className="research-runs__q">Experiment · {x.rounds} round{x.rounds === 1 ? '' : 's'} × {x.trials} trials{x.promoted_at ? ' · promoted' : ''}</span>
                <span className="research-runs__meta">
                  <span className={`hq-view__pill ${x.status === 'running' || x.status === 'queued' ? 'is-working' : x.status === 'failed' ? 'is-needs' : ''}`}>{STATUS[x.status]}</span>
                  <span>{x.status === 'running' ? x.phase : ''} {Math.round(x.used_tokens / 1000)}k tokens · {relativeShort(x.created_at)}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {detail && e && (
        <div className="panel-card research-detail" aria-live="polite">
          <div className="research-detail__head">
            <h2>Experiment {e.id}</h2>
            <span className="research-detail__actions">
              {(e.status === 'queued' || e.status === 'running') && <button type="button" className="link-btn" onClick={() => void run(() => rsiApi.act(e.id, 'cancel'))}>Cancel</button>}
              {e.status === 'failed' && <button type="button" className="link-btn" onClick={() => void run(() => rsiApi.act(e.id, 'resume', { tokens: 200_000 }))}>Go on (+200k tokens)</button>}
            </span>
          </div>
          {e.error && <div className="research-view__error">{e.error}</div>}
          <p className="research-detail__budget">{detail.trialsDone} trials scored · phase: {e.phase} · {Math.round(e.used_tokens / 1000)}k of {Math.round(e.max_tokens / 1000)}k tokens · suite {detail.suite.version} ({detail.suite.evolve} evolve, {detail.suite.heldout} held-out tasks)</p>
          {r && (
            <table className="rsi__table">
              <thead><tr><th /><th>Before</th><th>After</th></tr></thead>
              <tbody>
                <tr><td>Evolve tasks</td><td>{pct(r.baseline)}</td><td>{pct(r.final)}</td></tr>
                <tr><td>Held-out tasks (never seen by the search)</td><td>{pct(r.baselineHoldout)}</td><td>{pct(r.finalHoldout)}</td></tr>
              </tbody>
            </table>
          )}
          {detail.rounds.length > 0 && (
            <ol className="rsi__rounds">
              {detail.rounds.map((x) => (
                <li key={x.round}>
                  <strong>Round {x.round + 1}:</strong> {x.accepted ? 'kept' : x.rejected ? `not kept: ${x.rejected}` : 'scoring…'}
                  {x.score != null && ` (${pct(x.score)})`}{x.rationale && <span className="rsi__why"> {x.rationale}</span>}
                </li>
              ))}
            </ol>
          )}
          {r?.changed && (
            <>
              <div className="rsi__compare">
                <div><div className="section-label">Before</div><blockquote className="rsi__prompt">{detail.base.systemPrompt}</blockquote></div>
                <div><div className="section-label">After</div><blockquote className="rsi__prompt">{r.profile.systemPrompt}</blockquote></div>
              </div>
              {!e.promoted_at ? (
                <div className="research-wait__row">
                  <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void run(() => rsiApi.act(e.id, 'promote'))}>Promote this profile</button>
                  {!r.recommend && <span className="research-detail__budget">Not recommended: it did worse on the held-out tasks.</span>}
                </div>
              ) : <p className="research-detail__budget">Promoted {relativeShort(e.promoted_at)} ago.</p>}
            </>
          )}
          {r && !r.changed && <p className="research-detail__budget">No proposal beat the starting profile by more than the noise ({r.noise}). Nothing to promote.</p>}
          {r && <p className="rsi__limits">{r.limitations.join(' ')}</p>}
        </div>
      )}
    </section>
  );
}
