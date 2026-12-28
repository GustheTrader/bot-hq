import { ListChecks } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { hermesPi, type DurableJob, type HermesPi } from '../lib/hermesPi';
import { useStore } from '../store';
import { ChatView } from './ChatView';
import { prefillMessage } from './Composer';
import { ConfirmButton } from './config/ui';

const message = (e: unknown) => (e instanceof Error && e.message ? e.message : 'Something went wrong.');

const STARTERS = [
  { title: 'Work through a folder of files', text: 'Start a durable job that goes through these files one by one and writes a summary of each, then check it: ' },
  { title: 'Build something in steps', text: 'Plan this, hand the building to your durable worker, and check the result: ' },
  { title: 'Check on my jobs', text: 'How are your durable jobs going?' },
];

/** Hermes + Pi, under Bot Central: a Hermes bot's chat, with the long jobs its durable Pi worker is doing beside it. */
export function HermesPiView() {
  const [state, setState] = useState<HermesPi | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [panel, setPanel] = useState(() => window.innerWidth >= 1180);
  const load = useCallback(() => hermesPi.state().then((s) => { setState(s); setError(null); }).catch((e) => setError(message(e))), []);
  const bot = useStore((s) => s.bots.find((b) => b.id === state?.botId));

  const asked = useRef(false);
  const setup = useCallback(async () => {
    setError(null);
    try { await hermesPi.setup(); await useStore.getState().loadBots(); await load(); } catch (e) { setError(message(e)); }
  }, [load]);
  // The first visit makes the bot; `asked` keeps a re-render from asking again.
  useEffect(() => { if (state?.allowed && !state.botId && !asked.current) { asked.current = true; void setup(); } }, [state, setup]);

  // The chat shows the selected bot, so this page selects its own.
  const id = bot?.id;
  useEffect(() => { if (id && useStore.getState().selectedBotId !== id) useStore.getState().selectBot(id); }, [id]);
  const ready = useStore((s) => !!id && s.selectedBotId === id);

  // A turn may start or stop a job, and a running job ends by itself.
  const running = useStore((s) => !!id && !!s.live[id]?.isRunning);
  useEffect(() => { void load(); }, [load, running]);
  const working = running || !!state?.jobs.some((j) => j.status === 'running');
  useEffect(() => {
    if (!working) return;
    const t = setInterval(() => { void load(); }, 5000);
    return () => clearInterval(t);
  }, [working, load]);

  if (error && !(bot && ready)) {
    return (
      <main className="chat grok-page">
        <div className="grok-notice" role="alert">
          <h1 className="grok-notice__title">Hermes + Pi isn’t ready</h1>
          <p className="grok-notice__text">{error}</p>
          <button type="button" className="btn btn--primary" onClick={() => { void (state?.allowed && !state.botId ? setup() : load()); }}>Try again</button>
        </div>
      </main>
    );
  }
  if (state && !state.allowed) return <main className="chat grok-page"><p className="grok-signin__note">Hermes + Pi is only for the owner of this computer.</p></main>;
  if (!state || !bot || !ready) return <main className="chat grok-page"><p className="grok-signin__note" role="status">Setting up Hermes + Pi…</p></main>;

  return (
    <>
      <ChatView
        empty={(
          <div className="empty-chat">
            <BotAvatarFor bot={bot} size={96} className="bot-portrait--welcome" />
            <div className="empty-chat__title">What’s the long job?</div>
            <div className="empty-chat__sub">Hermes plans and checks it. Pi does the work and carries on if Bot HQ restarts.</div>
            <div className="grok-starters">
              {STARTERS.map((s) => <button key={s.title} type="button" className="grok-starter" onClick={() => prefillMessage(bot.id, s.text)}>{s.title}</button>)}
            </div>
          </div>
        )}
        side={(
          <button type="button" className="icon-btn icon-btn--bordered" onClick={() => setPanel(!panel)} aria-expanded={panel} aria-label={panel ? 'Hide jobs' : 'Show jobs'} title={panel ? 'Hide jobs' : 'Show jobs'}>
            <ListChecks size={16} aria-hidden />
          </button>
        )}
      />
      {panel && (
        <aside className="grok-panel" aria-label="Durable jobs">
          <h2 className="grok-panel__title">Durable jobs</h2>
          <p className="grok-panel__hint">{state.model.ready ? `Pi runs these on ${state.model.id}.` : 'The open model isn’t set up: add an Ollama Cloud key in Settings.'}</p>
          {error && <div className="card__error" role="alert">{error}</div>}
          {state.jobs.length === 0 && <p className="grok-signin__note">No jobs yet. Ask Hermes for something that takes a while.</p>}
          <ul className="durable-jobs">
            {state.jobs.map((j) => <Job key={j.id} job={j} onStop={() => hermesPi.stop(j.id).then(load, (e) => setError(message(e)))} />)}
          </ul>
        </aside>
      )}
    </>
  );
}

const STATUS: Record<DurableJob['status'], string> = { running: 'Running', done: 'Done', failed: 'Failed', stopped: 'Stopped' };
const when = (t: number) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function Job({ job, onStop }: { job: DurableJob; onStop: () => Promise<void> }) {
  return (
    <li className="durable-job">
      <div className="durable-job__head">
        <span className="durable-job__title">{job.title}</span>
        <span className={`durable-job__status is-${job.status}`}>{STATUS[job.status]}</span>
      </div>
      <span className="durable-job__time">{job.finishedAt ? `Ended ${when(job.finishedAt)}` : `Started ${when(job.createdAt)}`}</span>
      {job.error && <p className="durable-job__error">{job.error}</p>}
      <details>
        <summary>{job.answer ? 'Answer' : 'What it was asked'}</summary>
        <div className="durable-job__text">{job.answer ?? job.task}</div>
      </details>
      {job.status === 'running' && <ConfirmButton className="link-btn link-btn--small" confirmLabel="Stop it" title="Stops the work; files it made stay" onConfirm={onStop}>Stop</ConfirmButton>}
    </li>
  );
}
