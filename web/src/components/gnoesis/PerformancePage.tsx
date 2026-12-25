import { useEffect, useMemo, useState } from 'react';
import type { BotReview } from '@shared/types';
import { configApi, type Lesson } from '../../lib/configApi';
import { relativeShort } from '../../lib/time';
import { useStore } from '../../store';
import { useConfigUI, useVersion } from '../../configStore';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { errText } from '../work/shared';
import { openBotChat } from './openBot';
import { ConfirmButton } from '../config/ui';

const PERIODS = [7, 30, 90] as const;
const VERDICT: Record<BotReview['verdict'], string> = { new: 'Not enough yet', strong: 'Strong', steady: 'Steady', coaching: 'Needs coaching' };

function duration(ms: number | null): string {
  if (ms === null) return '–';
  if (ms < 3_600_000) return `${Math.max(1, Math.round(ms / 60_000))} min`;
  if (ms < 2 * 86_400_000) return `${(ms / 3_600_000).toFixed(1)} h`;
  return `${(ms / 86_400_000).toFixed(1)} d`;
}

function Stat({ label, value, hint }: { label: string; value: string | number; hint?: string }) {
  return (
    <div className="perf-stat" title={hint}>
      <div className="perf-stat__value">{value}</div>
      <div className="perf-stat__label">{label}</div>
    </div>
  );
}

/**
 * The corrections a bot has learned: rules distilled from your send-back reasons. They are injected into the
 * bot's prompt while switched on, and distillation only ever proposes ones that start switched off.
 */
function LessonsPanel({ botId }: { botId: string }) {
  const [open, setOpen] = useState(false);
  const [lessons, setLessons] = useState<Lesson[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () => configApi.lessons(botId)
    .then((r) => { setLessons(r.lessons); setError(null); })
    .catch((e) => { setLessons([]); setError(errText(e, 'Could not load the corrections')); });

  useEffect(() => {
    if (!open || lessons !== null) return;
    void load();
  }, [open, lessons]);

  const toggle = async (l: Lesson) => {
    try {
      const r = await configApi.setLesson(l.id, !l.active);
      setLessons((list) => list ? list.map((x) => (x.id === l.id ? r.lesson : x)) : list);
    } catch (e) { setError(errText(e, 'Could not change that rule')); }
  };

  const remove = async (l: Lesson) => {
    try { await configApi.deleteLesson(l.id); setLessons((list) => list ? list.filter((x) => x.id !== l.id) : list); } catch (e) { setError(errText(e, 'Could not delete that rule')); }
  };

  const distill = async () => {
    setBusy(true); setNote(null);
    try { const r = await configApi.distillLessons(botId); setLessons(r.lessons); setNote(r.note); } catch (e) { setError(errText(e, 'Could not distill the corrections')); }
    setBusy(false);
  };

  const active = lessons?.filter((l) => l.active).length ?? 0;

  return (
    <div className="perf-lessons">
      <div className="perf-lessons__head">
        <span className="cfg-section__label">Learned corrections{lessons ? ` · ${active} on of ${lessons.length}` : ''}</span>
        <button type="button" className="link-btn link-btn--small" onClick={() => setOpen(!open)}>{open ? 'Hide' : 'Show'}</button>
      </div>
      {open && (
        <div className="perf-lessons__body">
          {error && <div className="card__error" role="alert">{error}</div>}
          {note && <div className="perf-now">{note}</div>}
          {lessons === null ? <div className="perf-now">Loading…</div> : lessons.length === 0 ? (
            <div className="perf-now">Nothing learned yet. Send work back with a reason, then distill.</div>
          ) : (
            <ul className="perf-lessons__list">
              {lessons.map((l) => (
                <li key={l.id} className={`perf-lesson${l.active ? '' : ' is-off'}`}>
                  <label className="perf-lesson__check">
                    <input type="checkbox" checked={l.active} onChange={() => void toggle(l)} aria-label={l.active ? 'Switch this correction off' : 'Switch this correction on'} />
                  </label>
                  <span className="perf-lesson__text">{l.text}</span>
                  <span className="perf-lesson__meta">{l.source}{l.timesSeen > 1 ? ` · ×${l.timesSeen}` : ''}</span>
                  <ConfirmButton confirmLabel="Remove" onConfirm={() => remove(l)}>Remove</ConfirmButton>
                </li>
              ))}
            </ul>
          )}
          <div className="perf-lessons__foot">
            <button type="button" className="btn btn--secondary btn--sm" disabled={busy} onClick={() => void distill()}>{busy ? 'Distilling…' : 'Distill from send-backs'}</button>
            <span className="perf-now">Rules are proposed switched off; turn on the ones that read right.</span>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Performance reviews for bots, worked out from the board: what each bot picked up, how much was approved the
 * first time, how long its work waited for you, what is stuck, and why you sent work back. Bots read their own
 * review with my_review, which closes the loop: the send-back reasons are what they learn from.
 */
export function PerformancePage() {
  const allBots = useStore((s) => s.bots);
  const byId = useMemo(() => new Map(allBots.map((b) => [b.id, b])), [allBots]);
  const boardVersion = useVersion('board');
  const rosterVersion = useVersion('roster');
  const [days, setDays] = useState<number>(30);
  const [data, setData] = useState<{ days: number; bots: BotReview[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    configApi.reviews(days).then((r) => { if (current) { setData(r); setError(null); } }).catch((e) => { if (current) setError(errText(e, 'Could not load the reviews')); });
    return () => { current = false; };
  }, [days, boardVersion, rosterVersion]);

  if (error) return <div className="card__error" role="alert">{error}</div>;
  if (!data) return <div className="gw-lede">Loading…</div>;
  const anyWork = data.bots.some((b) => b.started || b.handedIn || b.approved || b.sentBack || b.open);

  return (
    <div className="perf">
      <p className="gw-lede">Each bot’s review comes from the board: what it picked up, how much you approved the first time, how long its work waited for you, and why you sent work back. Bots read their own review (my_review) and see your send-back reasons on their cards.</p>
      <div className="perf-bar" role="group" aria-label="Period">
        {PERIODS.map((p) => (
          <button key={p} type="button" className={`perf-period${days === p ? ' is-active' : ''}`} aria-pressed={days === p} onClick={() => { if (p !== days) { setData(null); setDays(p); } }}>Last {p} days</button>
        ))}
      </div>
      {!anyWork && (
        <div className="perf-empty">
          No board work yet. Reviews fill in as bots move cards: assign a card, Start it, then Approve or Send back.{' '}
          <button type="button" className="link-btn link-btn--small" onClick={() => useConfigUI.getState().setView('hq')}>Open the board in HQ activity →</button>
        </div>
      )}
      <div className="perf-list">
        {data.bots.map((r) => {
          const bot = byId.get(r.botId);
          const pct = r.firstPassRate === null ? '–' : `${Math.round(r.firstPassRate * 100)}%`;
          return (
            <section key={r.botId} className="perf-card" aria-labelledby={`perf-${r.botId}`}>
              <header className="perf-card__head">
                {bot && <BotAvatarFor bot={bot} size={28} />}
                <div className="perf-card__who">
                  <h2 id={`perf-${r.botId}`} className="perf-card__name">{r.name}</h2>
                  <div className="perf-card__summary">{r.summary}</div>
                </div>
                <span className={`perf-verdict perf-verdict--${r.verdict}`}>{VERDICT[r.verdict]}</span>
                <button type="button" className="btn btn--secondary btn--sm" onClick={() => openBotChat(r.botId)}>Chat</button>
              </header>
              <div className="perf-stats">
                <Stat label="First-time approval" value={pct} hint="Approved cards that were never sent back first" />
                <Stat label="Approved" value={r.approved} />
                <Stat label="Sent back" value={r.sentBack} />
                <Stat label="Started" value={r.started} />
                <Stat label="Wait in Review" value={duration(r.avgReviewWaitMs)} hint="From handing in to your decision (your side of the loop)" />
                <Stat label="Start to approval" value={duration(r.avgCycleMs)} />
              </div>
              <div className="perf-now">
                Now: {r.open} open · {r.inReview} waiting for you{r.stuck ? <> · <span className="perf-warn">{r.stuck} stuck 3+ days</span></> : null}
              </div>
              {r.research && (
                <div className="perf-now">
                  Research: {r.research.done} of {r.research.runs} run{r.research.runs === 1 ? '' : 's'} done
                  {r.research.avgCited !== null && ` · ${r.research.avgCited} sources cited per report`}
                  {r.research.waiting > 0 && <> · <span className="perf-warn">{r.research.waiting} waiting for you</span></>}
                  {r.research.failed > 0 && <> · <span className="perf-warn">{r.research.failed} failed</span></>}
                  {r.research.madeUpCitations > 0 && ` · ${r.research.madeUpCitations} made-up citations caught`}
                  {r.research.unsupportedAxioms > 0 && ` · ${r.research.unsupportedAxioms} unsupported axioms`}
                </div>
              )}
              <LessonsPanel botId={r.botId} />
              {r.feedback.length > 0 && (
                <div className="perf-feedback">
                  <div className="perf-feedback__title">Why work came back</div>
                  <ul>
                    {r.feedback.map((f) => (
                      <li key={`${f.cardId}:${f.at}`}><span className="perf-feedback__card">{f.title}</span> {f.reason} <span className="perf-feedback__when">{relativeShort(f.at)}</span></li>
                    ))}
                  </ul>
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
