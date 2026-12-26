import { useCallback, useEffect, useRef, useState } from 'react';
import type { Space } from '@shared/types';
import { MAX_ENV_TEXT, parseDotenv } from '@shared/lib/dotenv';
import { api } from '../../lib/api';
import { configApi, type SpaceSecret } from '../../lib/configApi';
import { relativeShort } from '../../lib/time';
import { useConfigUI } from '../../configStore';
import { ConfirmButton } from './ui';

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Settings → Secrets: the keys Bots may ask for (server/src/space-secrets.ts). One at a time, or a whole .env file
 * pasted, dropped or chosen. A value goes to the server once and is never sent back to the browser.
 */
export function SecretsSection() {
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [spaceId, setSpaceId] = useState(() => useConfigUI.getState().secretsSpaceId);
  const [secrets, setSecrets] = useState<SpaceSecret[] | null>(null);
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  // .env text waiting for a yes. It starts with a file dropped on a chat, when that is what opened this page.
  const [text, setText] = useState<string | null>(() => useConfigUI.getState().secretsDraft);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);

  useEffect(() => { useConfigUI.setState({ secretsDraft: null, secretsSpaceId: '' }); }, []);
  useEffect(() => { api.spaces().then((r) => setSpaces(r.spaces)).catch((e) => setError(message(e))); }, []);
  // Only the newest request may fill the list: an older answer arriving late would hide a secret just saved.
  const newest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++newest.current;
    const r = await configApi.secrets(spaceId);
    if (mine === newest.current) setSecrets(r.secrets);
  }, [spaceId]);
  useEffect(() => {
    let live = true;
    setSecrets(null);
    load().catch((e) => { if (live) setError(message(e)); });
    return () => { live = false; };
  }, [load]);
  const retry = () => { setError(null); load().catch((e) => setError(message(e))); };

  const parsed = text === null ? null : parseDotenv(text);
  const have = new Set((secrets ?? []).map((s) => s.name));

  const run = async (work: () => Promise<string>) => {
    setBusy(true); setError(null); setDone(null);
    try { const said = await work(); await load(); setDone(said); } catch (e) { setError(message(e)); } finally { setBusy(false); }
  };
  const readFile = async (f: File | undefined) => {
    if (!f) return;
    setError(null); setDone(null);
    if (f.size > MAX_ENV_TEXT) { setError('That file is too large for a list of keys.'); return; }
    try { setText(await f.text()); } catch { setError('Couldn’t read that file.'); }
  };
  const add = () => run(async () => {
    const said = `${name.trim()} saved.`;
    await configApi.addSecret(spaceId, { name: name.trim(), value });
    setName(''); setValue('');
    return said;
  });
  const save = () => run(async () => {
    const r = await configApi.importSecrets(spaceId, text ?? '');
    setText(null);
    return `${r.saved.length} secret${r.saved.length === 1 ? '' : 's'} saved.`;
  });

  return (
    <>
      <section className="cfg-section">
        <div className="cfg-card">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Who can use them</div>
              <div className="cfg-row__sub cfg-row__sub--wrap">{spaceId ? 'Only Bots in this workspace.' : 'Bots that are not in a workspace.'} A Bot asks for one by name, and you approve it unless you chose “Always allow”.</div>
            </div>
            <select className="text-input" value={spaceId} disabled={busy} onChange={(e) => { setSpaceId(e.target.value); setError(null); setDone(null); }} aria-label="Workspace" style={{ maxWidth: 220 }}>
              <option value="">General</option>
              {spaces.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
        </div>
      </section>

      <section className="cfg-section">
        <div className={`cfg-card cfg-drop${dragging ? ' is-dragging' : ''}`}
          onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(true); } }}
          onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
          onDrop={(e) => { if (e.dataTransfer.files.length) { e.preventDefault(); setDragging(false); void readFile(e.dataTransfer.files[0]); } }}>
          {error && <div className="card__error" role="alert">{error}</div>}
          {done && <div className="cfg-row"><div className="cfg-row__sub" role="status">{done}</div></div>}
          {parsed ? (
            <>
              <div className="cfg-row">
                <div className="cfg-row__text">
                  <div className="cfg-row__title">{parsed.entries.length ? `${parsed.entries.length} key${parsed.entries.length === 1 ? '' : 's'} found` : 'No keys found'}</div>
                  <div className="cfg-row__sub cfg-row__sub--wrap">{parsed.entries.length ? 'Nothing is saved yet. Check the names, then save.' : 'Each line should look like NAME=value, with a value after the equals sign.'}</div>
                </div>
              </div>
              {parsed.entries.length > 0 && <div className="cfg-row cfg-names">{parsed.entries.map((e) => <span key={e.name}><code className="cfg-code">{e.name}</code>{have.has(e.name) ? ' replaces the saved one' : ''}</span>)}</div>}
              {parsed.skipped.length > 0 && (
                <div className="cfg-row"><div className="cfg-row__sub cfg-row__sub--wrap">Left out: {parsed.skipped.map((s) => `line ${s.line}${s.name ? ` (${s.name})` : ''}, ${s.reason}`).join('; ')}.</div></div>
              )}
              <div className="cfg-row">
                <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy || secrets === null || !parsed.entries.length} onClick={() => void save()}>{busy ? 'Saving…' : 'Save to Secrets'}</button>
                <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => setText(null)}>Cancel</button>
              </div>
            </>
          ) : (
            <form className="cfg-row cfg-secret" onSubmit={(e) => { e.preventDefault(); if (name.trim() && value && !busy) void add(); }}>
              <input className="text-input" placeholder="KEY_NAME, or paste .env text" value={name} spellCheck={false} autoComplete="off" onChange={(e) => setName(e.target.value)} aria-label="Secret name"
                onPaste={(e) => { const t = e.clipboardData.getData('text'); if (/[=\n]/.test(t)) { e.preventDefault(); setError(null); setDone(null); setText(t); } }} />
              <input className="text-input" placeholder="value" type="password" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} aria-label="Secret value" />
              <button type="submit" className="cfg-btn cfg-btn--primary" disabled={busy || !name.trim() || !value}>Add</button>
              <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => file.current?.click()}>Choose .env file</button>
              <input ref={file} type="file" hidden aria-label="Choose .env file" onChange={(e) => { void readFile(e.target.files?.[0]); e.target.value = ''; }} />
            </form>
          )}
        </div>
        <div className="cfg-field__hint">You can also drop a .env file on this box.</div>
      </section>

      <section className="cfg-section">
        <div className="cfg-card">
          {secrets === null ? <div className="cfg-empty cfg-empty--flat">{error ? <>Couldn’t load the list. <button type="button" className="link-btn" onClick={retry}>Try again</button></> : 'Loading…'}</div>
            : !secrets.length ? <div className="cfg-empty cfg-empty--flat">No secrets here yet.</div>
              : secrets.map((s) => (
                <div key={s.id} className="cfg-row">
                  <div className="cfg-row__text">
                    <div className="cfg-row__title"><code className="cfg-code">{s.name}</code></div>
                    <div className="cfg-row__sub">{s.note ? `${s.note} · ` : ''}set {relativeShort(s.updatedAt)}</div>
                  </div>
                  <ConfirmButton onConfirm={() => run(async () => { await configApi.deleteSecret(spaceId, s.id); return `${s.name} deleted.`; })}>Delete</ConfirmButton>
                </div>
              ))}
        </div>
        <div className="cfg-field__hint">Values are encrypted on the server and never shown here again. Once you let a Bot read one, that Bot has the value.</div>
      </section>
    </>
  );
}
