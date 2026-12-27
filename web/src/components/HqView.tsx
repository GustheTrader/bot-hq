import { useState } from 'react';
import type { Bot, LiveState } from '@shared/types';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { activityStatus, isWaitingForYou } from '../lib/phrases';
import { displayName, useStore } from '../store';
import { useConfigUI } from '../configStore';
import { api } from '../lib/api';
import { LiveSignal } from './LiveSignal';
import { ProjectBoard } from './gnoesis/ProjectBoard';

export type Tier = 'needs' | 'working' | 'idle';

export function tierOf(live: LiveState | undefined): Tier {
  if (isWaitingForYou(live)) return 'needs';
  return live?.isRunning ? 'working' : 'idle';
}

/** Counts shown on the sidebar badge: bots that are working or waiting on the person. */
export function useActiveBotCount(): { working: number; needs: number } {
  const live = useStore((s) => s.live);
  let working = 0;
  let needs = 0;
  for (const l of Object.values(live)) {
    const t = tierOf(l);
    if (t === 'needs') needs += 1;
    else if (t === 'working') working += 1;
  }
  return { working, needs };
}

export function ActiveCard({ bot, live, tier }: { bot: Bot; live: LiveState; tier: Tier }) {
  const [sending, setSending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const q = live.question ?? null;
  const open = () => {
    useStore.getState().selectBot(bot.id);
    useConfigUI.getState().openChat();
  };
  /** Answer the bot's question right here: same endpoint the chat card uses, so the bot gets it as its next message. */
  const answer = async (option: string) => {
    if (!q || sending) return;
    setSending(option);
    setError(null);
    try {
      await api.answer(bot.id, q.seq, option);
      // The server pushes the new state too; clear it here so the card never sits there looking unanswered.
      useStore.setState((s) =>
        s.live[bot.id]?.question?.seq === q.seq
          ? { live: { ...s.live, [bot.id]: { ...s.live[bot.id], question: null, awaiting: null, activity: null } } }
          : {},
      );
    } catch (e) {
      setError((e as Error).message || 'Could not send your answer');
    } finally {
      setSending(null);
    }
  };
  const steps = live.steps ?? 0;
  return (
    <div className={`hq-card${tier === 'needs' ? ' is-needs' : ''}${q ? ' has-question' : ''}`}>
      <button type="button" className="hq-card__main" onClick={open}>
        <span className="hq-card__avatar"><BotAvatarFor bot={bot} size={40} /></span>
        <span className="hq-card__body">
          <span className="hq-card__top">
            <span className="hq-card__name">{displayName(bot)}</span>
            {live.grokJobId && <span className="hq-card__steps">from Grok Bot</span>}
            <span className="hq-card__status">{activityStatus(live, [])}</span>
            {steps > 0 && <span className="hq-card__steps">{steps} {steps === 1 ? 'step' : 'steps'}</span>}
          </span>
          <LiveSignal botId={bot.id} className="hq-card__signal" />
        </span>
      </button>
      {q && (
        <div className="hq-question">
          {q.options.length > 0 && (
            <div className="hq-question__options" role="group" aria-label={`Answer ${bot.name}`}>
              {q.options.map((opt, i) => (
                <button key={`${i}:${opt}`} type="button" className={`hq-option${sending === opt ? ' is-sending' : ''}`} disabled={!!sending} onClick={() => answer(opt)}>
                  <span className="hq-option__key">{String.fromCharCode(65 + i)}</span>
                  <span className="hq-option__label">{opt}</span>
                </button>
              ))}
            </div>
          )}
          <button type="button" className="hq-question__chat" onClick={open}>Reply in your own words</button>
          {error && <div className="card__error" role="alert">{error}</div>}
        </div>
      )}
    </div>
  );
}

/**
 * HQ activity: just the project board (kanban). What each bot is doing is in GnoesisWork (New and Needs attention),
 * so all that stays here of that is a count of the bots waiting on the person, which opens Needs attention.
 */
export function HqView() {
  const { needs } = useActiveBotCount();
  const showNeeds = () => {
    useConfigUI.getState().setWorkTab('attention');
    useConfigUI.getState().setView('tasks');
  };

  return (
    <main className="chat tasks-view hq-view">
      <header className="tasks-view__header">
        <h1 className="tasks-view__title">HQ activity</h1>
        <span className="hq-view__summary" aria-live="polite">
          {needs > 0 && (
            <button type="button" className="hq-view__pill is-needs" onClick={showNeeds} title="See what is waiting on you">
              {needs} need{needs === 1 ? 's' : ''} you
            </button>
          )}
        </span>
      </header>
      <div className="tasks-view__scroll">
        <section className="hq-board" aria-label="Project board"><ProjectBoard /></section>
      </div>
    </main>
  );
}
