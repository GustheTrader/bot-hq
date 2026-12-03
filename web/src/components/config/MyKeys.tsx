import { useCallback, useEffect, useState } from 'react';
import { configApi, type MyKeys as MyKeysData } from '../../lib/configApi';

/**
 * Settings → Subscriptions for an account that does not own the computer: its own model API keys. With one, its Bots
 * can run Pi, OpenCode and the DeepSeek Harness on those models, and Claude Code or Codex without a sign-in.
 * A key goes to the server once and never comes back to the browser.
 */
export function MyKeys() {
  const [data, setData] = useState<MyKeysData | null>(null);
  const [failed, setFailed] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const read = useCallback(() => { setFailed(false); configApi.myKeys().then(setData).catch(() => setFailed(true)); }, []);
  useEffect(() => { read(); }, [read]);

  if (failed) return <section className="cfg-section"><div className="cfg-card"><div className="cfg-empty cfg-empty--flat">Couldn’t read your API keys. <button type="button" className="link-btn link-btn--small" onClick={read}>Try again</button></div></div></section>;
  if (!data) return <section className="cfg-section"><div className="cfg-section__title">Your API keys</div><div className="cfg-card"><div className="cfg-empty cfg-empty--flat">Loading…</div></div></section>;
  if (data.computer) return null;

  const run = async (id: string, work: () => Promise<MyKeysData>) => {
    setBusy(id); setError(null);
    try { setData(await work()); setDrafts((d) => ({ ...d, [id]: '' })); }
    catch (e) { setError(e instanceof Error ? e.message : 'That did not work'); }
    finally { setBusy(null); }
  };

  return (
    <section className="cfg-section">
      <div className="cfg-section__title">Your API keys</div>
      <div className="cfg-field__hint" style={{ marginBottom: 8 }}>
        With a key, your Bots can run on {data.deepseek ? 'Pi, OpenCode or the DeepSeek Harness' : 'Pi or OpenCode'} with those models, and on Claude Code or Codex without a sign-in. OpenCode also has free models with no key.{data.manage ? '' : ' Only the workspace’s owner can change them.'}
      </div>
      <div className="cfg-card">
        {error && <div className="card__error" role="alert">{error}</div>}
        {data.keys.map((p) => (
          <form key={p.id} className="cfg-row cfg-key" onSubmit={(e) => { e.preventDefault(); const key = (drafts[p.id] ?? '').trim(); if (key) void run(p.id, () => configApi.saveMyKey(p.id, key)); }}>
            <span className={`computer-status-dot is-${p.saved ? 'on' : 'off'}`} aria-hidden />
            <div className="cfg-row__text">
              <div className="cfg-row__title">{p.name}{p.saved ? ' · Key saved' : ''}</div>
              <div className="cfg-row__sub">{p.note} <a href={p.keyUrl} target="_blank" rel="noreferrer noopener">Get a key</a></div>
            </div>
            {data.manage && (
              <div className="cfg-key__actions">
                <input className="text-input cfg-key__input" type="password" autoComplete="off" spellCheck={false} value={drafts[p.id] ?? ''}
                  onChange={(e) => setDrafts((d) => ({ ...d, [p.id]: e.target.value }))} placeholder={p.saved ? 'Paste a new key' : 'Paste key'} aria-label={`${p.name} API key`} />
                <button type="submit" className="cfg-btn cfg-btn--primary" disabled={busy !== null || !(drafts[p.id] ?? '').trim()}>{busy === p.id ? 'Working…' : 'Save'}</button>
                {p.saved && <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy !== null}
                  onClick={() => { if (window.confirm(`Remove your ${p.name} key? Your Bots lose it at their next turn.`)) void run(p.id, () => configApi.removeMyKey(p.id)); }}>Remove</button>}
              </div>
            )}
          </form>
        ))}
      </div>
      <div className="cfg-field__hint">Keys are used only by your own Bots, never anyone else’s, and are billed to you. A Bot reads a change at its next turn. A Bot with a terminal on the computer could read a saved key.</div>
    </section>
  );
}
