import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Bot, Routine } from '@shared/types';
import { configApi } from '../../lib/configApi';
import { useStore } from '../../store';
import { useVersion } from '../../configStore';
import { causeOf, nextDue, sortRoutines, type Cause } from '../../lib/routineHealth';
import { relativeShort } from '../../lib/time';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { openBotChat } from '../gnoesis/openBot';
import { Glyph } from '../config/glyphs';
import { nextRunLabel } from '../config/ui';
import { routineResultText } from '../RoutineResult';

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
  const overdue = r.overdueSince != null;
  const dot = failed ? causeOf(r.lastError) : !r.enabled ? 'off' : overdue ? 'stale' : r.lastStatus === 'ok' ? 'ok' : 'none';
  const next = r.enabled ? nextRunLabel(r.nextRunAt, r.timezone) : '';

  return (
    <div className={`rhop-row${failed ? ' is-failed' : ''}`}>
      <span className={`rhop-row__dot is-${dot}`} aria-hidden />
      <span className="rhop-row__text">
        <span className="rhop-row__title">{r.name}</span>
        <span className="rhop-row__meta">
          {bot && <><BotAvatarFor bot={bot} size={14} /><span>{bot.name}</span><span aria-hidden>·</span></>}
          <span>{r.enabled ? (r.description || r.schedule) : r.pausedByFailures ? 'Paused itself' : 'Paused'}</span>
          {next && <><span aria-hidden>·</span><span>{next}</span></>}
          <span aria-hidden>·</span>
          <span>{failed && r.lastRunAt != null ? `Last run failed · ${ago(r.lastRunAt)}` : routineResultText(r) ?? 'Has not run yet'}</span>
        </span>
        {failed && r.lastError && <span className="rhop-row__error">{r.lastError}</span>}
      </span>
      <span className="rhop-row__numbers">
        {r.failureCount > 0 && (
          <span className="rhop-chip is-fail" title="Failed runs in a row">{r.failureCount}×</span>
        )}
        {!r.enabled && r.failureCount === 0 && <span className="rhop-chip">off</span>}
        {overdue && <span className="rhop-chip is-warn" title="A run was due and did not start">missed {ago(r.overdueSince!)}</span>}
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
  const [failedToLoad, setFailedToLoad] = useState(false);
  const [, tick] = useState(0);
  const [note, setNote] = useState<string | null>(null);
  const say = (t: string) => { setNote(t); setTimeout(() => setNote(null), 2600); };

  const load = useCallback(() => {
    configApi.allRoutines().then((r) => { setRoutines(r.routines); setFailedToLoad(false); }).catch(() => setFailedToLoad(true));
  }, []);
  useEffect(load, [load, version]);

  // "5m ago" goes on counting while the page is open.
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 60_000); return () => clearInterval(t); }, []);
  // The server says when a run ends, not when one starts: look once just after the next one is due.
  useEffect(() => {
    const due = nextDue(routines ?? [], Date.now());
    if (due == null) return;
    const t = setTimeout(load, Math.min(due - Date.now() + 3000, 24 * 3600_000));
    return () => clearTimeout(t);
  }, [routines, load]);

  const act = (p: Promise<unknown>, done: string) => p.then(() => { say(done); load(); }).catch((e) => say((e as Error).message || 'That did not work'));

  const stats = useMemo(() => {
    const all = routines ?? [];
    const running = all.filter((r) => r.enabled);
    const sorted = sortRoutines(all);
    return {
      all, running, ...sorted,
      ok: running.filter((r) => r.lastStatus === 'ok').length,
      maxRunStreak: Math.max(0, ...sorted.failing.map((r) => r.failureCount)),
    };
  }, [routines]);

  const retry = <button type="button" className="btn btn--secondary btn--sm" onClick={load}>Try again</button>;
  if (routines === null) return failedToLoad
    ? <div className="tasks-empty" role="alert"><div className="tasks-empty__title">Could not load your routines</div><div className="tasks-empty__sub">They are still there. {retry}</div></div>
    : <div className="cfg-empty">Loading…</div>;

  const rows = (list: Routine[]) => (
    <div className="attn-list">
      {list.map((r) => (
        <Row key={r.id} r={r} bot={byId.get(r.botId)}
          onRun={() => act(configApi.runRoutine(r.id), 'Running now')}
          onToggle={() => act(configApi.setRoutine(r.id, !r.enabled), r.enabled ? 'Paused' : 'Resumed')} />
      ))}
    </div>
  );
  const section = (label: string, list: Routine[]) => list.length > 0 && (
    <section className="attn-section">
      <div className="section-label">{label} · {list.length}</div>
      {rows(list)}
    </section>
  );

  return (
    <div className="rhop">
      {note && <div className="rhop__note" role="status">{note}</div>}

      {failedToLoad && <div className="rhop__note" role="alert">Could not refresh, so this may be out of date. {retry}</div>}

      <div className="rhop-stats">
        <Stat label="Routines" value={String(stats.all.length)} sub={`${stats.running.length} on · ${stats.all.length - stats.running.length} off`} />
        <Stat label="Last run ok" value={stats.running.length ? `${Math.round((stats.ok / stats.running.length) * 100)}%` : '—'} sub={`${stats.ok} of ${stats.running.length} that are on`} tone={stats.ok < stats.running.length ? 'warn' : 'ok'} />
        <Stat label="Failing" value={String(stats.failing.length)} sub={stats.failing.length ? `${stats.groups.length} distinct cause${stats.groups.length === 1 ? '' : 's'}` : 'nothing broken'} tone={stats.failing.length ? 'fail' : 'ok'} />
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
              {rows(list)}
            </section>
          ))}
          {section('Healthy', stats.healthy)}
          {section('Missed, stopped, skipped or no result yet', stats.unproven)}
          {section('Paused', stats.paused)}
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
