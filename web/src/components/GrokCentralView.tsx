import { ArrowUpRight, Check, Copy, Orbit, SlidersHorizontal } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Bot } from '@shared/types';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { configApi, type ModelSignIn } from '../lib/configApi';
import { grokCentral, type CrewMember, type GrokCentral } from '../lib/grokCentral';
import { copyText } from '../lib/share';
import { useVersion } from '../configStore';
import { useStore } from '../store';
import { ChatView } from './ChatView';
import { prefillMessage } from './Composer';
import { LiveSignal } from './LiveSignal';
import { VoiceSettings } from './VoiceSettings';
import { ConfirmButton, Segmented } from './config/ui';

const message = (e: unknown) => (e instanceof Error && e.message ? e.message : 'Something went wrong.');

/**
 * Bot Central, the page Bot HQ opens on. Signed out of Grok it is the Grok sign-in; signed in it is the lead bot's
 * chat with its run settings and crew beside it.
 */
export function GrokCentralView() {
  const [state, setState] = useState<GrokCentral | null>(null);
  const [error, setError] = useState<string | null>(null);
  const roster = useVersion('roster');
  const load = useCallback(() => grokCentral.state().then((s) => { setState(s); setError(null); }).catch((e) => setError(message(e))), []);
  // A bot's engine or name changed (here or in another tab). Only what the crew list shows, so a busy bot's messages don't reload it.
  const engines = useStore((s) => s.bots.map((b) => [b.id, b.name, b.label, b.harness, b.provider, b.model, b.harnessModel].join('|')).join('\n'));
  useEffect(() => { void load(); }, [load, roster, engines]);
  // No Grok models yet means the engine that lists them is still starting: look again for a few minutes.
  const looks = useRef(0);
  useEffect(() => {
    if (!state?.signedIn || !state.botId || state.models.length || looks.current >= 40) return;
    const timer = setTimeout(() => { looks.current++; void load(); }, 5000);
    return () => clearTimeout(timer);
  }, [state, load]);

  if (!state) {
    return (
      <main className="chat grok-page">
        {error && <Notice title="Bot Central didn’t load" text={error} action="Try again" onAction={() => { setError(null); void load(); }} />}
      </main>
    );
  }
  if (!state.signedIn) return <GrokSignIn manage={state.manage} onSignedIn={load} />;
  return <Workbench state={state} reload={load} />;
}

function Notice({ title, text, action, onAction }: { title: string; text: string; action: string; onAction: () => void }) {
  return (
    <div className="grok-notice" role="alert">
      <h1 className="grok-notice__title">{title}</h1>
      <p className="grok-notice__text">{text}</p>
      <button type="button" className="btn btn--primary" onClick={onAction}>{action}</button>
    </div>
  );
}

// ---------- signed out: the Grok sign-in ----------

function GrokSignIn({ manage, onSignedIn }: { manage: boolean; onSignedIn: () => Promise<void> }) {
  const [pending, setPending] = useState<ModelSignIn['pending']>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Picks up a sign-in already under way (a reload, another tab), and notices when xAI approves it.
  const check = useCallback(async () => {
    try {
      const grok = (await configApi.myModels()).models.find((m) => m.provider === 'grok');
      setError(null);
      if (grok?.signedIn) { await onSignedIn(); return; }
      setPending(grok?.pending ?? null);
    } catch (e) { setError(message(e)); }
  }, [onSignedIn]);
  useEffect(() => { void check(); }, [check]);
  const waiting = pending?.state === 'waiting' ? pending : null;
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => { void check(); }, 3000);
    return () => clearInterval(t);
  }, [!!waiting, check]);

  const start = async () => {
    setBusy(true); setError(null);
    try { setPending((await configApi.startMyModel('grok')).pending); } catch (e) { setError(message(e)); } finally { setBusy(false); }
  };
  const cancel = async () => { try { await configApi.cancelMyModel('grok'); setPending(null); setError(null); } catch (e) { setError(message(e)); } };
  const copy = async () => { if (waiting?.code && (await copyText(waiting.code))) { setCopied(true); setTimeout(() => setCopied(false), 2000); } };
  const failed = error ?? (pending?.state === 'error' ? pending.error : null);

  return (
    <main className="chat grok-page">
      <section className="grok-signin" aria-labelledby="grok-signin-title">
        <span className="grok-signin__mark"><Orbit size={30} strokeWidth={1.6} aria-hidden /></span>
        <h1 id="grok-signin-title" className="grok-signin__title">Sign in to Grok to get going</h1>
        <p className="grok-signin__lead">Grok plans and checks the work. Your open-source agents and models, which cost less to run, do most of it.</p>
        {!manage ? (
          <p className="grok-signin__note">The workspace’s owner signs in to Grok. Ask them to open this page.</p>
        ) : waiting ? (
          <div className="grok-code" role="status">
            <span className="grok-code__label">Enter this code on xAI’s page</span>
            <button type="button" className="grok-code__value" onClick={copy} title="Copy the code">
              {waiting.code}{copied ? <Check size={18} aria-label="Copied" /> : <Copy size={18} aria-hidden />}
            </button>
            <a className="btn btn--primary grok-signin__go" href={waiting.url} target="_blank" rel="noreferrer noopener" onClick={() => { void copy(); }}>Copy code and open xAI <ArrowUpRight size={16} aria-hidden /></a>
            <span className="grok-code__wait">Waiting for you to approve it there. <button type="button" className="link-btn link-btn--small" onClick={cancel}>Cancel</button></span>
          </div>
        ) : (
          <button type="button" className="btn btn--primary grok-signin__go" disabled={busy} onClick={start}>{busy ? 'Getting your code… (up to 3 minutes the first time)' : 'Sign in with Grok'}</button>
        )}
        {failed && <div className="card__error" role="alert">{failed}</div>}
        {manage && <p className="grok-signin__note">Uses your SuperGrok or X Premium+ plan. You sign in on xAI’s own page, so Bot HQ never sees your password.</p>}
      </section>
    </main>
  );
}

// ---------- signed in: the lead's chat, its settings and its crew ----------

const STARTERS = [
  { title: 'Plan and hand out a project', text: 'Plan this project, give each part to the lowest-cost agent that can do it well, and check what comes back: ' },
  { title: 'Work through a long document', text: 'Split this into parts, have the open model summarize each one, then check the summaries and give me the key points: ' },
  { title: 'Compare several drafts', text: 'Have the open model write three different drafts of this, then pick the best one and improve it: ' },
];

const wide = () => window.innerWidth >= 1180;

function Workbench({ state, reload }: { state: GrokCentral; reload: () => Promise<void> }) {
  const bot = useStore((s) => s.bots.find((b) => b.id === state.botId));
  const [error, setError] = useState<string | null>(null);
  const [panel, setPanel] = useState(wide);
  const asked = useRef(false);

  const setup = useCallback(async () => {
    setError(null);
    try { await grokCentral.setup(); await useStore.getState().loadBots(); await reload(); } catch (e) { setError(message(e)); }
  }, [reload]);
  // The first visit after signing in makes the bot; `asked` keeps a re-render from asking again.
  useEffect(() => { if (!state.botId && !asked.current) { asked.current = true; void setup(); } }, [state.botId, setup]);

  // The chat shows the selected bot, so this page selects its own.
  const id = bot?.id;
  useEffect(() => { if (id && useStore.getState().selectedBotId !== id) useStore.getState().selectBot(id); }, [id]);
  const ready = useStore((s) => !!id && s.selectedBotId === id);

  // A turn that just ended may have found the Grok sign-in refused: checking again brings the sign-in screen back.
  const running = useStore((s) => !!id && !!s.live[id]?.isRunning);
  const wasRunning = useRef(false);
  useEffect(() => { if (wasRunning.current && !running) void reload(); wasRunning.current = running; }, [running, reload]);

  if (error) return <main className="chat grok-page"><Notice title="Bot Central isn’t ready" text={error} action="Try again" onAction={() => { void setup(); }} /></main>;
  if (!bot || !ready) return <main className="chat grok-page"><p className="grok-signin__note" role="status">Setting up Bot Central…</p></main>;

  return (
    <>
      <ChatView
        empty={(
          <div className="empty-chat">
            <BotAvatarFor bot={bot} size={96} className="bot-portrait--welcome" />
            <div className="empty-chat__title">What should the team work on?</div>
            <div className="empty-chat__sub">Grok plans it, hands parts to your crew, and checks the results.</div>
            <div className="grok-starters">
              {STARTERS.map((s) => <button key={s.title} type="button" className="grok-starter" onClick={() => prefillMessage(bot.id, s.text)}>{s.title}</button>)}
            </div>
          </div>
        )}
        side={(
          <button type="button" className="icon-btn icon-btn--bordered" onClick={() => setPanel(!panel)} aria-expanded={panel} aria-label={panel ? 'Hide run settings' : 'Show run settings'} title={panel ? 'Hide run settings' : 'Show run settings'}>
            <SlidersHorizontal size={16} aria-hidden />
          </button>
        )}
      />
      {panel && <RunSettings key={bot.id} bot={bot} state={state} reload={reload} />}
    </>
  );
}

const EFFORTS: { value: Bot['effort']; label: string }[] = [{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }, { value: 'xhigh', label: 'Max' }];
const TIERS: Record<CrewMember['tier'], string> = { open: 'Low cost', plan: 'Paid plan', unknown: 'Cost unknown' };

function RunSettings({ bot, state, reload }: { bot: Bot; state: GrokCentral; reload: () => Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState(bot.instructions);
  const [saving, setSaving] = useState(false);
  const run = async (fn: () => Promise<unknown>) => { setError(null); try { await fn(); } catch (e) { setError(message(e)); } };
  // A model picked earlier that Grok no longer lists still shows as what is set.
  const models = bot.model && !state.models.includes(bot.model) ? [bot.model, ...state.models] : state.models;
  const bots = useStore((s) => s.bots);
  const live = useStore((s) => s.live);

  return (
    <aside className="grok-panel" aria-label="Run settings">
      <h2 className="grok-panel__title">Run settings</h2>
      {error && <div className="card__error" role="alert">{error}</div>}
      {state.onGrok === false && (
        <div className="grok-panel__warn" role="status">
          This bot’s engine was switched away from Grok.
          <button type="button" className="btn btn--secondary btn--sm" onClick={() => run(async () => { await grokCentral.setModel(state.models[0] ?? null); await reload(); })}>Put it back on Grok</button>
        </div>
      )}
      <div className="grok-panel__field">
        <label className="grok-panel__label" htmlFor="grok-model">Grok model</label>
        <select id="grok-model" className="text-input" value={bot.model ?? ''} disabled={!models.length} onChange={(e) => run(async () => { await grokCentral.setModel(e.target.value || null); await reload(); })}>
          <option value="">{models.length ? 'Grok’s default' : 'Models are still loading'}</option>
          {models.map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
      </div>
      <div className="grok-panel__field">
        <span className="grok-panel__label">Thinking</span>
        <Segmented label="Thinking" value={bot.effort} options={EFFORTS} onChange={(effort) => run(() => configApi.updateBot(bot.id, { effort }))} />
      </div>
      <div className="grok-panel__field">
        <label className="grok-panel__label" htmlFor="grok-instructions">Your instructions</label>
        <textarea id="grok-instructions" className="text-input grok-panel__text" rows={5} value={text} onChange={(e) => setText(e.target.value)} placeholder="Anything Grok should always follow, such as who handles what." />
        {text !== bot.instructions && (
          <button type="button" className="btn btn--primary btn--sm" disabled={saving} onClick={() => run(async () => { setSaving(true); try { await configApi.updateBot(bot.id, { instructions: text }); } finally { setSaving(false); } })}>{saving ? 'Saving…' : 'Save instructions'}</button>
        )}
      </div>

      <h2 className="grok-panel__title">Voice</h2>
      <VoiceSettings bot={bot} />

      <h2 className="grok-panel__title">Crew</h2>
      <p className="grok-panel__hint">Who Grok can hand work to, lowest cost first.</p>
      <ul className="grok-crew">
        <li className="grok-crew__row">
          <span className="grok-crew__open"><Orbit size={16} aria-hidden /></span>
          <span className="grok-crew__text"><span className="grok-crew__name">Open model</span><span className="grok-crew__model">{state.openModel.ready ? state.openModel.id : 'Not set up: add an Ollama Cloud key in Settings'}</span></span>
          {state.openModel.ready && <span className="grok-crew__tier is-open">{TIERS.open}</span>}
        </li>
        {state.crew.map((m) => {
          const b = bots.find((x) => x.id === m.id);
          const busy = !!live[m.id]?.isRunning || !!live[m.id]?.awaiting;
          return (
            <li key={m.id}>
              <button type="button" className="grok-crew__row" onClick={() => useStore.getState().selectBot(m.id)} title={`Open ${m.name}`}>
                {b && <BotAvatarFor bot={b} size={28} />}
                <span className="grok-crew__text">
                  <span className="grok-crew__name">{m.name}</span>
                  {busy ? <LiveSignal botId={m.id} /> : <span className="grok-crew__model">{m.model ?? (m.harness === 'hermes' ? 'Default model' : m.harness)}</span>}
                </span>
                <span className={`grok-crew__tier is-${m.tier}`}>{TIERS[m.tier]}</span>
              </button>
            </li>
          );
        })}
      </ul>
      <button type="button" className="btn btn--secondary btn--sm" onClick={() => useStore.getState().setModal('create')}>Add a Bot</button>

      {state.manage && (
        <div className="grok-panel__foot">
          <span>Signed in to Grok</span>
          <ConfirmButton className="link-btn link-btn--small" confirmLabel="Sign out" title="Every Bot that uses this Grok sign-in loses it" onConfirm={() => run(async () => { await configApi.signOutMyModel('grok'); await reload(); })}>Sign out</ConfirmButton>
        </div>
      )}
    </aside>
  );
}
