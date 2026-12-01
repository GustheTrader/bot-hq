import { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../../store';
import { BotAvatarFor } from '../../avatar/BotAvatar';

/**
 * "Send to…": pick one or more other bots to take over a piece of work (a waiting item or a routine), to clear a
 * bottleneck. `allowMove` adds "Remove it from this bot" (routines; a waiting item always moves).
 */
export function SendToBots({ fromBotId, onSend, allowMove = false, label = 'Send to…' }: {
  fromBotId: string;
  onSend: (botIds: string[], move: boolean) => Promise<unknown>;
  allowMove?: boolean;
  label?: string;
}) {
  const allBots = useStore((s) => s.bots);
  const bots = useMemo(() => allBots.filter((b) => b.kind !== 'team' && b.id !== fromBotId), [allBots, fromBotId]);
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [move, setMove] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLSpanElement>(null);

  // Closes on a click outside, and on Escape.
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); };
  }, [open]);

  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const send = async () => {
    setBusy(true); setError(null);
    try { await onSend(picked, allowMove ? move : true); setOpen(false); setPicked([]); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not send it'); }
    finally { setBusy(false); }
  };

  return (
    <span className="send-to" ref={box}>
      <button type="button" className="send-to__btn" aria-expanded={open} onClick={() => setOpen((o) => !o)}>{label}</button>
      {open && (
        <div className="send-to__panel" role="dialog" aria-label="Send to other bots">
          {bots.length === 0 ? <div className="send-to__empty">No other bots yet.</div> : (
            <div className="send-to__list">
              {bots.map((b) => (
                <label key={b.id} className="send-to__bot">
                  <input type="checkbox" checked={picked.includes(b.id)} onChange={() => toggle(b.id)} />
                  <BotAvatarFor bot={b} size={20} />
                  <span>{b.name}</span>
                </label>
              ))}
            </div>
          )}
          {allowMove && (
            <label className="send-to__move">
              <input type="checkbox" checked={move} onChange={(e) => setMove(e.target.checked)} />
              <span>Remove it from this bot</span>
            </label>
          )}
          {error && <div className="send-to__error" role="alert">{error}</div>}
          <button type="button" className="btn btn--primary btn--sm" disabled={!picked.length || busy} onClick={send}>
            {busy ? 'Sending…' : picked.length > 1 ? `Send to ${picked.length} bots` : 'Send'}
          </button>
        </div>
      )}
    </span>
  );
}
