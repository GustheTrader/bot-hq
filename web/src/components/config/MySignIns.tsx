import { useCallback, useEffect, useRef, useState } from 'react';
import { configApi, type ModelSignIn } from '../../lib/configApi';
import { ConfirmButton } from './ui';

const SITE: Record<ModelSignIn['provider'], string> = { claude: 'claude.ai', codex: 'auth.openai.com', grok: 'accounts.x.ai' };
const USES: Record<ModelSignIn['provider'], string> = {
  claude: 'Lets your Bots run on Claude Code, and on Claude in Hermes, with your own Claude plan.',
  codex: 'Lets your Bots run on Codex, and on ChatGPT models in Hermes, with your own ChatGPT plan.',
  grok: 'Lets your Bots use Grok in Hermes with your own xAI account.',
};

/**
 * Settings → Subscriptions for an account that does not own the computer: its own Claude, ChatGPT and Grok sign-ins.
 * Each is the provider's own sign-in (a link plus a one-time code); Bot HQ never sees a password or token.
 */
export function MySignIns() {
  const [models, setModels] = useState<ModelSignIn[] | null>(null);
  // Per provider: starting Grok must not free Claude's button while Claude's own action is still running.
  const [busy, setBusy] = useState<Partial<Record<ModelSignIn['provider'], boolean>>>({});
  // Per provider, so one provider's reload never clears another's failure; `checkError` = the status check itself.
  const [errors, setErrors] = useState<Partial<Record<ModelSignIn['provider'], string>>>({});
  const [checkError, setCheckError] = useState<string | null>(null);
  const [claudeCode, setClaudeCode] = useState('');
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  // A failed check keeps the last status on screen (and polling going) and says so, rather than emptying the list.
  const load = useCallback(() => configApi.myModels()
    .then((r) => { setModels(r.models); setCheckError(null); return r.models; })
    .catch((e) => { setModels((m) => m ?? []); setCheckError(e instanceof Error ? `Couldn’t check your sign-ins: ${e.message}` : 'Couldn’t check your sign-ins.'); return null; }), []);
  useEffect(() => { void load(); return () => { if (timer.current) clearInterval(timer.current); }; }, [load]);

  // While a device code is waiting, check every few seconds until the provider approves it.
  const waiting = models?.some((m) => m.pending?.state === 'waiting' && !m.pending.needsCode) ?? false;
  useEffect(() => {
    if (!waiting) return;
    timer.current = setInterval(() => { void load(); }, 3000);
    return () => { if (timer.current) clearInterval(timer.current); };
  }, [waiting, load]);

  const run = async (id: ModelSignIn['provider'], fn: () => Promise<unknown>) => {
    setBusy((b) => ({ ...b, [id]: true })); setErrors((x) => ({ ...x, [id]: undefined }));
    try { await fn(); await load(); } catch (e) { setErrors((x) => ({ ...x, [id]: e instanceof Error ? e.message : 'Something went wrong' })); }
    finally { setBusy((b) => ({ ...b, [id]: false })); }
  };

  return (
    <section className="cfg-section">
      <div className="cfg-section__title">Your sign-ins</div>
      <div className="cfg-field__hint" style={{ marginBottom: 8 }}>Your own model plans, for your Bots only. Without one, your Bots run on Hermes with the free open-weight model.</div>
      <div className="cfg-card">
        {!models ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : models.map((m) => {
          const p = m.pending;
          return (
            <div key={m.provider} className="cfg-row my-signin">
              <span className={`computer-status-dot is-${m.signedIn ? 'on' : 'off'}`} aria-hidden />
              <div className="cfg-row__text">
                <div className="cfg-row__title">{m.name}{m.signedIn ? ` · ${m.plan ?? 'Signed in'}` : ''}</div>
                <div className="cfg-row__sub">{USES[m.provider]}</div>
                {p?.state === 'waiting' && (p.needsCode ? (
                  <div className="gh-device my-signin__step" role="status">
                    <a className="btn btn--primary btn--sm" href={p.url} target="_blank" rel="noreferrer noopener">Open {SITE[m.provider]}</a>
                    <span className="gh-device__step">Sign in there, then paste the code it shows:</span>
                    <input className="text-input my-signin__code" value={claudeCode} onChange={(e) => setClaudeCode(e.target.value)} placeholder="Code from Claude" aria-label="Code from Claude" />
                    <button type="button" className="btn btn--secondary btn--sm" disabled={!claudeCode.trim() || !!busy[m.provider]}
                      onClick={() => run(m.provider, async () => { await configApi.finishClaude(claudeCode.trim()); setClaudeCode(''); })}>{busy[m.provider] ? 'Finishing…' : 'Finish'}</button>
                    <button type="button" className="link-btn link-btn--small" onClick={() => run(m.provider, () => configApi.cancelMyModel(m.provider))}>Cancel</button>
                  </div>
                ) : (
                  <div className="gh-device my-signin__step" role="status">
                    <span className="gh-device__step">Enter this code on {SITE[m.provider]}:</span>
                    <button type="button" className="gh-device__code" onClick={() => navigator.clipboard?.writeText(p.code ?? '').catch(() => {})} title="Copy the code">{p.code}</button>
                    <a className="btn btn--primary btn--sm" href={p.url} target="_blank" rel="noreferrer noopener" onClick={() => navigator.clipboard?.writeText(p.code ?? '').catch(() => {})}>Open {SITE[m.provider]}</a>
                    <span className="gh-device__wait">Waiting for you to approve…</span>
                    <button type="button" className="link-btn link-btn--small" onClick={() => run(m.provider, () => configApi.cancelMyModel(m.provider))}>Cancel</button>
                  </div>
                ))}
                {p?.state === 'error' && <div className="gh-connect__error" role="alert">{p.error}</div>}
                {errors[m.provider] && <div className="gh-connect__error" role="alert">{errors[m.provider]}</div>}
              </div>
              <div className="cfg-item__actions">
                {m.signedIn ? (
                  <ConfirmButton className="btn btn--secondary btn--sm" title={`Sign out of ${m.name}`} onConfirm={() => run(m.provider, () => configApi.signOutMyModel(m.provider))}>Sign out</ConfirmButton>
                ) : p?.state !== 'waiting' && (
                  <button type="button" className="btn btn--primary btn--sm" disabled={!!busy[m.provider]} onClick={() => run(m.provider, () => configApi.startMyModel(m.provider))}>
                    {busy[m.provider] ? (m.provider === 'grok' ? 'Preparing… (up to a minute)' : 'Starting…') : 'Sign in'}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {checkError && <div className="card__error" role="alert">{checkError}</div>}
      <div className="cfg-field__hint">Each sign-in is the provider’s own page; Bot HQ only shows its link and code and never sees your password or token. Signing out takes it away from all your Bots at once.</div>
    </section>
  );
}
