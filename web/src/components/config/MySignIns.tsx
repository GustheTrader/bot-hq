import { useCallback, useEffect, useRef, useState } from 'react';
import { configApi, type ModelSignIn } from '../../lib/configApi';
import { ConfirmButton } from './ui';

const SITE: Record<ModelSignIn['provider'], string> = { claude: 'claude.ai', codex: 'auth.openai.com', grok: 'accounts.x.ai', gemini: 'accounts.google.com' };
const USES: Record<ModelSignIn['provider'], string> = {
  claude: 'Lets your Bots run on Claude Code, and on Claude in Hermes, with your own Claude plan.',
  codex: 'Lets your Bots run on Codex, and on ChatGPT models in Hermes, with your own ChatGPT plan.',
  grok: 'Lets your Bots use Grok in Hermes with your own xAI account.',
  gemini: 'Lets your Bots run on Gemini CLI with your own Google account (free with Gemini Code Assist, or your Google AI plan).',
};
/** The computer's sign-ins reach everything on it: the Code tools as well as every Bot. */
/** Copies a one-time code; falls back to a hidden text field where the clipboard API is missing or refused. */
async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fall back below */ }
  const field = document.createElement('textarea');
  field.value = text; field.setAttribute('readonly', ''); field.style.position = 'fixed'; field.style.opacity = '0';
  document.body.appendChild(field); field.select();
  try { return document.execCommand('copy'); } catch { return false; } finally { field.remove(); }
}

const COMPUTER_USES: Record<ModelSignIn['provider'], string> = {
  claude: 'Claude Code in the Code tools (T3 Code, OpenCode, herdr, Cloudroom), your Claude Code Bots, and Claude in Hermes.',
  codex: 'Codex in the Code tools, your Codex Bots, and ChatGPT models in Hermes.',
  grok: 'Grok in your main Bot’s Hermes.',
  gemini: 'Gemini CLI in the Code tools (herdr, Cloudroom) and your Gemini CLI Bots.',
};

/**
 * Settings → Subscriptions sign-ins: Claude, ChatGPT, Grok and Google (Gemini CLI). For an account that does not own the computer, its own;
 * with `computer`, the computer's, which the Code tools and all the owner's Bots use, so one sign-in here carries over.
 * Each is the provider's own sign-in (a link plus a one-time code); Bot HQ never sees a password or token.
 */
export function MySignIns({ computer = false, onChanged }: { computer?: boolean; onChanged?: () => void } = {}) {
  const [manage, setManage] = useState(true);
  const [models, setModels] = useState<ModelSignIn[] | null>(null);
  // Per provider: starting Grok must not free Claude's button while Claude's own action is still running.
  const [busy, setBusy] = useState<Partial<Record<ModelSignIn['provider'], boolean>>>({});
  // Per provider, so one provider's reload never clears another's failure; `checkError` = the status check itself.
  const [errors, setErrors] = useState<Partial<Record<ModelSignIn['provider'], string>>>({});
  const [checkError, setCheckError] = useState<string | null>(null);
  // The code Claude or Google shows after sign-in, per provider, until it is pasted back.
  const [codes, setCodes] = useState<Partial<Record<ModelSignIn['provider'], string>>>({});
  // Which provider's code was just copied (or couldn't be), shown on its Copy button for a moment.
  const [copied, setCopied] = useState<{ provider: ModelSignIn['provider']; ok: boolean } | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (copiedTimer.current) clearTimeout(copiedTimer.current); }, []);
  const copyCode = async (provider: ModelSignIn['provider'], code: string | null | undefined) => {
    if (!code) return;
    const ok = await copyText(code);
    setCopied({ provider, ok });
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopied(null), 2000);
  };
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  // A failed check keeps the last status on screen (and polling going) and says so, rather than emptying the list.
  const load = useCallback(() => configApi.myModels()
    .then((r) => { setModels(r.models); setManage(r.manage !== false); setCheckError(null); return r.models; })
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
    try { await fn(); await load(); onChanged?.(); } catch (e) { setErrors((x) => ({ ...x, [id]: e instanceof Error ? e.message : 'Something went wrong' })); }
    finally { setBusy((b) => ({ ...b, [id]: false })); }
  };

  return (
    <section className="cfg-section">
      <div className="cfg-section__title">{computer ? 'Sign in on the computer' : 'Your sign-ins'}</div>
      <div className="cfg-field__hint" style={{ marginBottom: 8 }}>
        {computer
          ? `One sign-in here carries over to the Code tools and all your Bots: they read the computer’s own sign-ins.${manage ? '' : ' Only the computer’s owner can change them.'}`
          : 'Your own model plans, for your Bots only. Without one, your Bots run on Hermes with the free open-weight model.'}
      </div>
      <div className="cfg-card">
        {!models ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : models.map((m) => {
          const p = m.pending;
          return (
            <div key={m.provider} className="cfg-row my-signin">
              <span className={`computer-status-dot is-${m.signedIn ? 'on' : 'off'}`} aria-hidden />
              <div className="cfg-row__text">
                <div className="cfg-row__title">{m.name}{m.signedIn ? ` · ${m.plan ?? 'Signed in'}` : ''}</div>
                <div className="cfg-row__sub">{(computer ? COMPUTER_USES : USES)[m.provider]}</div>
                {p?.state === 'waiting' && (p.needsCode ? (
                  <div className="gh-device my-signin__step" role="status">
                    <a className="btn btn--primary btn--sm" href={p.url} target="_blank" rel="noreferrer noopener">Open {SITE[m.provider]}</a>
                    <span className="gh-device__step">Sign in there, then paste the code it shows:</span>
                    <input className="text-input my-signin__code" value={codes[m.provider] ?? ''} onChange={(e) => setCodes((c) => ({ ...c, [m.provider]: e.target.value }))}
                      placeholder={`Code from ${m.provider === 'gemini' ? 'Google' : 'Claude'}`} aria-label={`Code from ${m.provider === 'gemini' ? 'Google' : 'Claude'}`} autoComplete="off" spellCheck={false} />
                    <button type="button" className="btn btn--secondary btn--sm" disabled={!(codes[m.provider] ?? '').trim() || !!busy[m.provider] || (m.provider !== 'claude' && m.provider !== 'gemini')}
                      onClick={() => { const p2 = m.provider; if (p2 !== 'claude' && p2 !== 'gemini') return; void run(p2, async () => { await configApi.finishMyModel(p2, (codes[p2] ?? '').trim()); setCodes((c) => ({ ...c, [p2]: '' })); }); }}>{busy[m.provider] ? 'Finishing… (up to a minute)' : 'Finish'}</button>
                    <button type="button" className="link-btn link-btn--small" onClick={() => run(m.provider, () => configApi.cancelMyModel(m.provider))}>Cancel</button>
                  </div>
                ) : (
                  <div className="gh-device my-signin__step" role="status">
                    <span className="gh-device__step">Enter this code on {SITE[m.provider]}:</span>
                    <button type="button" className="gh-device__code" onClick={() => copyCode(m.provider, p.code)} title="Copy the code">{p.code}</button>
                    <button type="button" className="btn btn--secondary btn--sm" onClick={() => copyCode(m.provider, p.code)} aria-live="polite">
                      {copied?.provider === m.provider ? (copied.ok ? 'Copied' : 'Couldn’t copy: select it') : 'Copy'}
                    </button>
                    <a className="btn btn--primary btn--sm" href={p.url} target="_blank" rel="noreferrer noopener" onClick={() => { void copyCode(m.provider, p.code); }}>Open {SITE[m.provider]}</a>
                    <span className="gh-device__wait">Waiting for you to approve…</span>
                    <button type="button" className="link-btn link-btn--small" onClick={() => run(m.provider, () => configApi.cancelMyModel(m.provider))}>Cancel</button>
                  </div>
                ))}
                {p?.state === 'error' && <div className="gh-connect__error" role="alert">{p.error}</div>}
                {errors[m.provider] && <div className="gh-connect__error" role="alert">{errors[m.provider]}</div>}
              </div>
              <div className="cfg-item__actions">
                {!manage ? null : m.signedIn ? (
                  <ConfirmButton className="btn btn--secondary btn--sm"
                    title={computer ? `Sign the computer out of ${m.name}: the Code tools and all your Bots lose it` : `Sign out of ${m.name}`}
                    onConfirm={() => run(m.provider, () => configApi.signOutMyModel(m.provider))}>Sign out</ConfirmButton>
                ) : p?.state !== 'waiting' && (
                  <button type="button" className="btn btn--primary btn--sm" disabled={!!busy[m.provider]} onClick={() => run(m.provider, () => configApi.startMyModel(m.provider))}>
                    {busy[m.provider] ? (m.provider === 'grok' || m.provider === 'gemini' ? 'Preparing… (up to a minute)' : 'Starting…') : 'Sign in'}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {checkError && <div className="card__error" role="alert">{checkError}</div>}
      <div className="cfg-field__hint">Each sign-in is the provider’s own page; Bot HQ only shows its link and code and never sees your password or token. {computer ? 'Signing out takes it away from the Code tools and all your Bots at once.' : 'Signing out takes it away from all your Bots at once.'}</div>
    </section>
  );
}
