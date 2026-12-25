import { useCallback, useEffect, useState } from 'react';
import { configApi, type AccessToken } from '../../lib/configApi';
import { relativeShort } from '../../lib/time';
import { ConfirmButton, shortDate } from './ui';

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Settings → Access tokens: let a script or another app reach your Bots without your sign-in (server/src/access-tokens.ts). */
export function TokensSection() {
  const [tokens, setTokens] = useState<AccessToken[] | null>(null);
  const [name, setName] = useState('');
  const [scope, setScope] = useState<AccessToken['scope']>('read');
  const [days, setDays] = useState('90');
  const [made, setMade] = useState<{ name: string; secret: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => { setTokens((await configApi.accessTokens()).tokens); }, []);
  const retry = useCallback(() => { setError(null); load().catch((e) => setError(message(e))); }, [load]);
  useEffect(retry, [retry]);

  const create = async () => {
    setBusy(true); setError(null);
    try {
      const r = await configApi.createAccessToken({ name: name.trim(), scope, expiresInDays: days ? Number(days) : null });
      setMade({ name: r.token.name, secret: r.secret }); setCopied(false); setName('');
      setTokens((t) => [r.token, ...(t ?? [])]);
    } catch (e) { setError(message(e)); } finally { setBusy(false); }
  };
  const copy = async () => {
    if (!made) return;
    try { await navigator.clipboard.writeText(made.secret); setCopied(true); } catch { setError('Couldn’t copy. Select the token and copy it yourself.'); }
  };

  return (
    <>
      <section className="cfg-section">
        <div className="cfg-card">
          {error && <div className="card__error" role="alert">{error}</div>}
          <form className="cfg-row cfg-secret" onSubmit={(e) => { e.preventDefault(); if (name.trim() && !busy) void create(); }}>
            <input className="text-input" placeholder="What will use it, e.g. Home laptop" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} aria-label="Token name" />
            <select className="text-input" value={scope} onChange={(e) => setScope(e.target.value as AccessToken['scope'])} aria-label="What it can do">
              <option value="read">Read only</option>
              <option value="message">Read and message Bots</option>
            </select>
            <select className="text-input" value={days} onChange={(e) => setDays(e.target.value)} aria-label="Expires">
              <option value="30">Expires in 30 days</option>
              <option value="90">Expires in 90 days</option>
              <option value="365">Expires in 1 year</option>
              <option value="">Never expires</option>
            </select>
            <button type="submit" className="cfg-btn cfg-btn--primary" disabled={busy || !name.trim()}>{busy ? 'Working…' : 'Create'}</button>
          </form>
          {made && (
            <div className="cfg-row cfg-secret" role="status">
              <div className="cfg-row__text">
                <div className="cfg-row__title">Copy “{made.name}” now</div>
                <div className="cfg-row__sub cfg-row__sub--wrap">This is the only time it is shown.</div>
                <code className="cfg-code cfg-token">{made.secret}</code>
              </div>
              <button type="button" className="cfg-btn cfg-btn--primary" onClick={() => void copy()}>{copied ? 'Copied' : 'Copy'}</button>
              <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setMade(null)}>Done</button>
            </div>
          )}
        </div>
        <div className="cfg-field__hint">Tokens can read your Bots, chats, tasks, routines and board. With “Read and message Bots” they can also send a message or stop a run. They can never answer approval cards, read secrets or change settings.</div>
      </section>

      <section className="cfg-section">
        <div className="cfg-card">
          {tokens === null ? <div className="cfg-empty cfg-empty--flat">{error ? <>Couldn’t load the list. <button type="button" className="link-btn" onClick={retry}>Try again</button></> : 'Loading…'}</div>
            : !tokens.length ? <div className="cfg-empty cfg-empty--flat">No access tokens yet.</div>
              : tokens.map((t) => {
                const expired = t.expiresAt !== null && t.expiresAt <= Date.now();
                return (
                  <div key={t.id} className="cfg-row">
                    <div className="cfg-row__text">
                      <div className="cfg-row__title">{t.name} <code className="cfg-code">{t.prefix}…</code></div>
                      <div className="cfg-row__sub cfg-row__sub--wrap">{t.scope === 'read' ? 'Read only' : 'Read and message Bots'} · {t.lastUsedAt ? `last used ${relativeShort(t.lastUsedAt)}` : 'never used'} · {t.expiresAt === null ? 'never expires' : `${expired ? 'expired' : 'expires'} ${shortDate(t.expiresAt)}`}</div>
                    </div>
                    <ConfirmButton onConfirm={async () => { setError(null); try { await configApi.deleteAccessToken(t.id); await load(); } catch (e) { setError(message(e)); } }}>Delete</ConfirmButton>
                  </div>
                );
              })}
        </div>
        <div className="cfg-field__hint">To use one, send it as a header: <code className="cfg-code">Authorization: Bearer bothq_sk_…</code> to <code className="cfg-code">{window.location.origin}/api/bots</code></div>
      </section>
    </>
  );
}
