import { useEffect, useState } from 'react';
import { configApi, type Checkins } from '../../lib/configApi';
import { Field } from './ui';

/** Standing instructions for the messages the main bot starts itself (its check-ins). Times are set by asking in chat. */
export function CheckinInstructions({ botName }: { botName: string }) {
  const [saved, setSaved] = useState<Checkins | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);
  useEffect(() => {
    configApi.checkins().then((c) => { setSaved(c); setDraft(c.instructions); }).catch(() => setNote({ text: 'Could not load check-ins.', error: true }));
  }, []);

  const save = async () => {
    setBusy(true); setNote(null);
    try {
      const next = await configApi.saveCheckins({ instructions: draft });
      setSaved(next); setDraft(next.instructions); setNote({ text: 'Saved' });
    } catch (e) {
      setNote({ text: e instanceof Error ? e.message : 'Could not save', error: true });
    } finally { setBusy(false); }
  };

  const when = !saved ? '' : saved.enabled && saved.times.length ? `Check-ins are on: ${saved.times.join(', ')} (${saved.timezone}).` : `Check-ins are off. Ask ${botName} in chat to turn them on.`;
  return (
    <section className="cfg-section">
      <Field label="Check-in instructions" htmlFor="cfg-checkins" hint={`${when} What ${botName} should raise, what to skip, and the tone, when it writes to you first.`.trim()}>
        <textarea id="cfg-checkins" className="text-input cfg-textarea" rows={4} value={draft} maxLength={2000} disabled={!saved}
          placeholder="e.g. Tell me about anything blocking a customer. Skip newsletters. Two sentences at most." onChange={(e) => { setDraft(e.target.value); setNote(null); }} />
      </Field>
      <div className="cfg-editor__actions">
        {note && <span className={`cfg-savebar__note${note.error ? ' is-error' : ''}`} role="status">{note.text}</span>}
        <button type="button" className="btn btn--primary btn--sm" disabled={!saved || busy || draft.trim() === saved.instructions} onClick={save}>{busy ? 'Saving…' : 'Save'}</button>
      </div>
    </section>
  );
}
