import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { isGateTool, useGate, type GateAction, type GateApproval, type GateJob } from '../lib/gate';
import { displayName, useStore } from '../store';
import { useConfigUI } from '../configStore';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { ConfirmButton } from './config/ui';

const message = (e: unknown) => (e instanceof Error && e.message ? e.message : 'Something went wrong.');
const when = (t: number | string) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const SOURCE: Record<GateJob['source'], string> = { user: 'You asked', grok: 'From Bot Central', routine: 'Routine', bot: 'Another bot asked', system: 'Follow-up', durable: 'Long job, Pi worker' };
const STATUS: Record<GateJob['status'], string> = { waiting: 'Waiting', running: 'Running', done: 'Done', failed: 'Failed', stopped: 'Stopped' };

/** Jobs, under Bot Central: what waits for a yes, and every bot's job with pause and stop. */
export function JobsView() {
  const { state, error, load, act } = useGate();
  useEffect(() => { void load(); }, [load]);
  const [failed, setFailed] = useState<string | null>(null);
  const run = async (f: () => Promise<unknown>) => { setFailed(null); try { await f(); } catch (e) { setFailed(message(e)); void load(); } };
  const onAct = (id: string, a: GateAction) => run(() => act(id, a));

  return (
    <main className="chat tasks-view jobs-view">
      <header className="tasks-view__header">
        <h1 className="tasks-view__title">Jobs</h1>
        <NotifyButton />
      </header>
      <div className="tasks-view__scroll">
        <div className="jobs-view__body">
          {(failed ?? error) && <div className="card__error" role="alert">{failed ?? error}</div>}
          {!state && !error && <p className="grok-signin__note" role="status">Loading…</p>}
          {state?.deploy && (
            <div className="grok-panel__warn" role="status">
              <strong>An update to Bot HQ is on hold</strong>
              <span>{state.deploy.detail}</span>
            </div>
          )}
          {state && state.approvals.length > 0 && (
            <section aria-labelledby="jobs-ask">
              <h2 id="jobs-ask" className="grok-panel__title">Needs your yes</h2>
              <ul className="durable-jobs">
                {state.approvals.map((a) => <Question key={a.id} ask={a} job={state.open.find((j) => j.id === a.jobId)} mayAllow={state.mayAllow || !isGateTool(a.tool)} onAnswer={(d) => run(async () => { await api.approve(a.id, d); await load(); })} />)}
              </ul>
            </section>
          )}
          {state && (
            <section aria-labelledby="jobs-open">
              <h2 id="jobs-open" className="grok-panel__title">Now</h2>
              {state.open.length === 0 && <p className="grok-signin__note">No bot is working.</p>}
              <ul className="durable-jobs">{state.open.map((j) => <Job key={j.id} job={j} onAct={onAct} />)}</ul>
            </section>
          )}
          {state && state.recent.length > 0 && (
            <section aria-labelledby="jobs-recent">
              <h2 id="jobs-recent" className="grok-panel__title">Finished</h2>
              <ul className="durable-jobs">{state.recent.map((j) => <Job key={j.id} job={j} onAct={onAct} />)}</ul>
            </section>
          )}
        </div>
      </div>
    </main>
  );
}

function BotName({ id }: { id: string }) {
  const bot = useStore((s) => s.bots.find((b) => b.id === id));
  if (!bot) return <span className="jobs-view__bot">A bot that was removed</span>;
  return (
    <button type="button" className="jobs-view__bot" title="Open its chat" onClick={() => { useStore.getState().selectBot(id); useConfigUI.getState().openChat(); }}>
      <BotAvatarFor bot={bot} size={20} />
      {displayName(bot)}
    </button>
  );
}

function Question({ ask, job, mayAllow, onAnswer }: { ask: GateApproval; job: GateJob | undefined; mayAllow: boolean; onAnswer: (d: 'allow' | 'always' | 'deny') => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const answer = async (d: 'allow' | 'always' | 'deny') => { setBusy(true); await onAnswer(d); setBusy(false); };
  return (
    <li className="durable-job jobs-view__ask">
      <div className="durable-job__head">
        <span className="durable-job__title">{ask.title}</span>
        <BotName id={ask.botId} />
      </div>
      {ask.detail && <div className="durable-job__text jobs-view__detail">{ask.detail}</div>}
      <span className="durable-job__time">Asked {when(ask.createdAt)}{job ? ` · ${job.title}` : ''}</span>
      {mayAllow ? (
        <div className="card__actions jobs-view__actions">
          <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => answer('deny')}>Don’t allow</button>
          {(!isGateTool(ask.tool) || job) && <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => answer('always')}>{isGateTool(ask.tool) ? 'Allow for this whole job' : 'Always allow'}</button>}
          <button type="button" className="btn btn--primary" disabled={busy} onClick={() => answer('allow')}>Allow</button>
        </div>
      ) : <span className="durable-job__time">Only the workspace owner can answer this.</span>}
    </li>
  );
}

function Job({ job, onAct }: { job: GateJob; onAct: (id: string, a: GateAction) => Promise<void> }) {
  const open = job.status === 'waiting' || job.status === 'running';
  return (
    <li className="durable-job">
      <div className="durable-job__head">
        <span className="durable-job__title">{job.title}</span>
        <span className={`durable-job__status is-${job.paused ? 'paused' : job.status}`}>{job.paused ? 'Paused' : STATUS[job.status]}</span>
      </div>
      <div className="jobs-view__meta">
        <BotName id={job.botId} />
        <span className="durable-job__time">{SOURCE[job.source]} · {job.finishedAt ? `ended ${when(job.finishedAt)}` : job.startedAt ? `started ${when(job.startedAt)}` : `asked ${when(job.createdAt)}`}</span>
      </div>
      {job.reason && <p className="durable-job__error">{job.reason}</p>}
      {open && (
        <div className="jobs-view__buttons">
          {job.paused
            ? <button type="button" className="link-btn link-btn--small" onClick={() => onAct(job.id, 'resume')}>Resume</button>
            : <button type="button" className="link-btn link-btn--small" title={job.status === 'running' ? 'It holds before its next step' : 'It does not start until you resume it'} onClick={() => onAct(job.id, 'pause')}>Pause</button>}
          <ConfirmButton className="link-btn link-btn--small" confirmLabel="Stop it" title="Ends the job; what it already did stays" onConfirm={() => onAct(job.id, 'stop')}>Stop</ConfirmButton>
        </div>
      )}
    </li>
  );
}

function NotifyButton() {
  const [permission, setPermission] = useState(() => (typeof Notification === 'undefined' ? 'denied' : Notification.permission));
  if (permission !== 'default') return null;
  return <button type="button" className="link-btn link-btn--small" onClick={() => { void Notification.requestPermission().then(setPermission); }}>Notify me when a bot needs a yes</button>;
}
