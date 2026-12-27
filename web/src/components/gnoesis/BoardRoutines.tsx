import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Bot, Routine, WaitingItem } from '@shared/types';
import { configApi } from '../../lib/configApi';
import { relativeShort } from '../../lib/time';
import { useStore } from '../../store';
import { useVersion } from '../../configStore';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { nextRunLabel } from '../config/ui';
import { RoutineResult } from '../RoutineResult';
import { SendToBots } from './SendToBots';
import { openBotChat } from './openBot';

const errText = (e: unknown) => (e instanceof Error && e.message ? e.message : 'Something went wrong');

/**
 * GnoesisWork → All work, under the tasks: the work waiting behind each bot's current turn (delete it, or send it to other bots to
 * clear a bottleneck), then every bot's routines (run now, pause, send to other bots, delete).
 */
export function BoardRoutines() {
  const bots = useStore((s) => s.bots);
  const byId = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const routinesVersion = useVersion('routines');
  const waitingVersion = useVersion('waiting');
  const [routines, setRoutines] = useState<Routine[] | null>(null);
  const [waiting, setWaiting] = useState<WaitingItem[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const say = (t: string) => { setNote(t); setTimeout(() => setNote(null), 2600); };

  const loadRoutines = useCallback(() => { configApi.allRoutines().then((r) => setRoutines(r.routines)).catch(() => setRoutines([])); }, []);
  const loadWaiting = useCallback(() => { configApi.waiting().then((r) => setWaiting(r.waiting)).catch(() => setWaiting([])); }, []);
  useEffect(loadRoutines, [loadRoutines, routinesVersion]);
  useEffect(loadWaiting, [loadWaiting, waitingVersion]);

  const act = (p: Promise<unknown>, done: string) => p.then(() => say(done)).catch((e) => say(errText(e)));

  return (
    <div className="board-routines">
      {note && <div className="board-routines__note" role="status">{note}</div>}

      {waiting.length > 0 && (
        <section aria-label="Waiting work">
          <div className="board-routines__head">
            <span className="section-label">Waiting</span>
            <span className="board-routines__hint">Queued behind a bot’s current turn. Delete it, or send it to other bots to clear the bottleneck.</span>
          </div>
          <div className="board-routines__list">
            {waiting.map((w) => (
              <Row key={w.id} bot={byId.get(w.botId)} title={w.label} sub={`${w.text.replace(/\s+/g, ' ').slice(0, 140)} · queued ${relativeShort(w.queuedAt)}`}>
                {w.movable ? (
                  <>
                    <SendToBots fromBotId={w.botId} onSend={(ids) => configApi.sendWaiting(w.id, ids).then(() => { say('Sent'); loadWaiting(); })} />
                    <button type="button" className="send-to__btn" onClick={() => act(configApi.deleteWaiting(w.id).finally(loadWaiting), 'Deleted')}>Delete</button>
                  </>
                ) : <span className="board-routines__hint">Cancel it in Grok Bot</span>}
              </Row>
            ))}
          </div>
        </section>
      )}

      <section aria-label="Routines">
        <div className="board-routines__head">
          <span className="section-label">Routines</span>
          <span className="board-routines__hint">Every bot’s scheduled jobs. Add one by asking a bot in chat, or a GitHub backup in its settings.</span>
        </div>
        {!routines ? <div className="board-routines__hint">Loading…</div> : routines.length === 0 ? (
          <div className="board-routines__empty">No routines yet.</div>
        ) : (
          <div className="board-routines__list">
            {routines.map((r) => (
              <Row key={r.id} bot={byId.get(r.botId)} title={r.name}
                sub={[r.enabled ? (r.description || r.schedule) : 'Paused', r.enabled ? nextRunLabel(r.nextRunAt, r.timezone) : '', r.action === 'github-backup' ? backupWhat(r) : ''].filter(Boolean).join(' · ')}
                note={<RoutineResult r={r} />}>
                <button type="button" className="send-to__btn" onClick={() => act(configApi.runRoutine(r.id), 'Running now')}>Run now</button>
                <button type="button" className="send-to__btn" onClick={() => act(configApi.setRoutine(r.id, !r.enabled).then(loadRoutines), r.enabled ? 'Paused' : 'Resumed')}>{r.enabled ? 'Pause' : 'Resume'}</button>
                {!r.schedule.startsWith('event:') && <SendToBots fromBotId={r.botId} allowMove onSend={(ids, move) => configApi.sendRoutine(r.id, ids, move).then(() => { say(move ? 'Moved' : 'Sent'); loadRoutines(); })} />}
                <button type="button" className="send-to__btn send-to__btn--danger" onClick={() => { if (window.confirm(`Delete the routine “${r.name}”?`)) act(configApi.deleteRoutine(r.id).then(loadRoutines), 'Deleted'); }}>Delete</button>
              </Row>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

/** "memories, skills and trace": what a backup routine pushes. */
export function backupWhat(r: Pick<Routine, 'backup'>): string {
  const parts = [r.backup?.memory && 'memories', r.backup?.skills && 'skills', r.backup?.trace && 'trace'].filter(Boolean) as string[];
  return parts.length ? `GitHub: ${parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0]}` : 'GitHub';
}

function Row({ bot, title, sub, note, children }: { bot: Bot | undefined; title: string; sub: string; note?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="board-routines__row">
      <button type="button" className="board-routines__bot" title={bot ? `Open ${bot.name}` : undefined} onClick={() => bot && openBotChat(bot.id)} disabled={!bot}>
        {bot && <BotAvatarFor bot={bot} size={26} />}
      </button>
      <div className="board-routines__text">
        <div className="board-routines__title"><span className="board-routines__who">{bot?.name ?? 'A removed bot'}</span> {title}</div>
        <div className="board-routines__sub">{sub}</div>
        {note}
      </div>
      <div className="board-routines__actions">{children}</div>
    </div>
  );
}
