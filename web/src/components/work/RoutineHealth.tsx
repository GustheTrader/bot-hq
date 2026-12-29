import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Bot, Routine } from '@shared/types';
import { configApi } from '../../lib/configApi';
import { useStore } from '../../store';
import { useVersion } from '../../configStore';
import { relativeShort } from '../../lib/time';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { openBotChat } from '../gnoesis/openBot';
import { Glyph } from '../config/glyphs';

/**
 * Why a routine failed, folded into the bucket that decides what a person does about it.
 * An auth or subscription failure is one fix; a logic failure is a different job entirely.
 */
type Cause = 'auth' | 'timeout' | 'logic';

function causeOf(error: string | null): Cause {
  const e = (error ?? '').toLowerCase();
  if (/401|403|unauthori[sz]ed|authenticat|forbidden|subscription|api key|credential|token expired|sign in|login/.test(e)) return 'auth';
  if (/timeout|terminated|killed|unknown_execution|deadline|etimedout|econnreset/.test(e)) return 'timeout';
  return 'logic';
}

const CAUSE_LABEL: Record<Cause, string> = {
  auth: 'Auth',
  timeout: 'Timeout',
  logic: 'Logic',
};

/** What a person does about this bucket, in one line. */
const CAUSE_FIX: Record<Cause, string> = {
  auth: 'one credential fix clears every routine in this row',
  timeout: 'runs are being cut off — check runtime limits and the bot’s queue',
  logic: 'the bot’s own work is failing — open its chat for the trace',
};

const ago = (ts: number) => {
  const r = relativeShort(ts);
  return r === 'now' ? 'just now' : r === 'Yesterday' ? 'yesterday' : `${r} ago`;
};

function Row({ r, bot, onRun, onToggle }: { r: Routine; bot?: Bot; onRun: () => void; onToggle: () => void }) {
  const failed = r.lastStatus === 'failed';
  const stale = r.enabled && r.nextRunAt != null && r.nextRunAt < Date.now();
  const cause = failed ? causeOf(r.lastError) : null;
  const schedule = r.enabled ? (r.description || r.schedule) : 'Paused';

  return (
    <div className={`rhop-row${failed ? ' is-failed' : ''}`}>
      <span className={`rhop-row__dot is-${failed ? cause : r.enabled ? (stale ? 'stale' : 'ok') : 'off'}`} aria-hidden />
      <span className="rhop-row__text">
        <span className="rhop-row__title">{r.name}</span>
        <span className="rhop-row__meta">
          {bot && <><BotAvatarFor bot={bot} size={14} /><span>{bot.name}</span><span aria-hidden>·</span></>}
          <span>{schedule}</span>
          {r.enabled && r.nextRunAt != null && <><span aria-hidden>·</span><span>{stale ? 'overdue' : `next ${ago(r.nextRunAt).replace(' ago', '')}`}</span></>}
          {r.lastRunAt != null && <><span aria-hidden>·</span><span>last {ago(r.lastRunAt)}</span></>}
        </span>
        {failed && r.lastError && <span className="rhop-row__error">{r.lastError}</span>}
      </span>
      <span className="rhop-row__numbers">
        {r.failureCount > 0 && (
          <span className="rhop-chip is-fail" title="Failed runs in a row">{r.failureCount}×</span>
        )}
        {!r.enabled && r.failureCount === 0 && <span className="rhop-chip">off</span>}
        {stale && <span className="rhop-chip is-warn">overdue</span>}
      </span>
      <span className="rhop-row__actions">
        {bot && <button type="button" className="btn btn--secondary btn--sm" onClick={() => openBotChat(bot.id)}>Chat</button>}
        <button type="button" className="btn btn--secondary btn--sm" onClick={onRun}>Run</button>
        <button type="button" className="btn btn--secondary btn--sm" onClick={onToggle}>{r.enabled ? 'Pause' : 'Resume'}</button>
      </span>
    </div>
  );
}

/**
 * Work → Routine health. Every routine on the account with the number that matters: did the last run finish,
 * how many in a row have failed, when it next fires. Failed routines group by cause, because an auth failure
 * and a logic failure want two different fixes.
 */
export function RoutineHealth() {
  const bots = useStore((s) => s.bots);
  const byId = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const version = useVersion('routines');
  const [routines, setRoutines] = useState<Routine[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const say = (t: string) => { setNote(t); setTimeout(() => setNote(null), 2600); };

  const load = useCallback(() => {
    configApi.allRoutines().then((r) => setRoutines(r.routines)).catch(() => setRoutines([]));
  }, []);
  useEffect(load, [load, version]);

  const act = (p: Promise<unknown>, done: string) => p.then(() => { say(done); load(); }).catch((e) => say((e as Error).message || 'That did not work'));

  const stats = useMemo(() => {
    const all = routines ?? [];
    const running = all.filter((r) => r.enabled);
    const failed = all.filter((r) => r.lastStatus === 'failed');
    const clean = running.filter((r) => r.lastStatus === 'ok');
    const successRate = running.length ? clean.length / running.length : 1;
    const groups = new Map<Cause, Routine[]>();
    for (const r of failed) {
      const c = causeOf(r.lastError);
      groups.set(c, [...(groups.get(c) ?? []), r]);
    }
    const order: Cause[] = ['auth', 'timeout', 'logic'];
    return {
      all, running, failed, successRate,
      groups: order.filter((c) => groups.has(c)).map((c) => [c, groups.get(c)!] as [Cause, Routine[]]),
      maxRunStreak: Math.max(0, ...all.map((r) => r.failureCount)),
    };
  }, [routines]);

  if (routines === null) return <div className="cfg-empty">Loading…</div>;

  return (
    <div className="rhop">
      {note && <div className="rhop__note" role="status">{note}</div>}

      <div className="rhop-stats">
        <Stat label="Routines" value={String(stats.all.length)} sub={`${stats.running.length} on · ${stats.all.length - stats.running.length} off`} />
        <Stat label="Last run ok" value={`${Math.round(stats.successRate * 100)}%`} sub={`${stats.running.filter((r) => r.lastStatus === 'ok').length} of ${stats.running.length} running`} tone={stats.successRate < 1 ? 'warn' : 'ok'} />
        <Stat label="Failing" value={String(stats.failed.length)} sub={stats.failed.length ? `${stats.groups.length} distinct cause${stats.groups.length === 1 ? '' : 's'}` : 'nothing broken'} tone={stats.failed.length ? 'fail' : 'ok'} />
        <Stat label="Worst streak" value={stats.maxRunStreak ? `${stats.maxRunStreak}×` : '—'} sub={stats.maxRunStreak ? 'consecutive failures' : 'no failure streak'} tone={stats.maxRunStreak ? 'fail' : 'ok'} />
      </div>

      {stats.all.length === 0 ? (
        <div className="tasks-empty">
          <Glyph name="play" size={28} opacity={0.35} />
          <div className="tasks-empty__title">No routines yet</div>
          <div className="tasks-empty__sub">Ask a bot in chat to schedule one, and it shows up here with its last result.</div>
        </div>
      ) : (
        <>
          {stats.groups.map(([cause, list]) => (
            <section key={cause} className="attn-section">
              <div className="section-label rhop-cause-label">
                <span className={`rhop-chip is-${cause === 'auth' ? 'fail' : cause === 'timeout' ? 'warn' : 'fail'}`}>{CAUSE_LABEL[cause]}</span>
                <span>{list.length} failing</span>
                <span className="rhop-cause-label__fix">{CAUSE_FIX[cause]}</span>
              </div>
              <div className="attn-list">
                {list.map((r) => (
                  <Row key={r.id} r={r}
                    bot={byId.get(r.botId)}
                    onRun={() => act(configApi.runRoutine(r.id), 'Running now')}
                    onToggle={() => act(configApi.setRoutine(r.id, !r.enabled), r.enabled ? 'Paused' : 'Resumed')} />
                ))}
              </div>
            </section>
          ))}

          <section className="attn-section">
            <div className="section-label">Healthy · {stats.running.filter((r) => r.lastStatus !== 'failed').length}</div>
            <div className="attn-list">
              {stats.running.filter((r) => r.lastStatus !== 'failed').length === 0
                ? <div className="attn-row"><span className="attn-row__meta">Nothing in this bucket.</span></div>
                : stats.running.filter((r) => r.lastStatus !== 'failed').map((r) => (
                  <Row key={r.id} r={r} bot={byId.get(r.botId)}
                    onRun={() => act(configApi.runRoutine(r.id), 'Running now')}
                    onToggle={() => act(configApi.setRoutine(r.id, !r.enabled), r.enabled ? 'Paused' : 'Resumed')} />
                ))}
            </div>
          </section>

          {stats.all.length - stats.running.length > 0 && (
            <section className="attn-section">
              <div className="section-label">Paused · {stats.all.length - stats.running.length}</div>
              <div className="attn-list">
                {stats.all.filter((r) => !r.enabled).map((r) => (
                  <Row key={r.id} r={r} bot={byId.get(r.botId)}
                    onRun={() => act(configApi.runRoutine(r.id), 'Running now')}
                    onToggle={() => act(configApi.setRoutine(r.id, !r.enabled), 'Resumed')} />
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub: string; tone?: 'ok' | 'warn' | 'fail' }) {
  return (
    <div className={`rhop-stat${tone ? ` is-${tone}` : ''}`}>
      <span className="rhop-stat__label">{label}</span>
      <span className="rhop-stat__value">{value}</span>
      <span className="rhop-stat__sub">{sub}</span>
    </div>
  );
}
