import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Subscription, Toolkit } from '@shared/types';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { configApi, type ComputerDetails, type KeyList } from '../../lib/configApi';
import { relativeShort } from '../../lib/time';
import type { CSSProperties } from 'react';
import { PALETTES, useConfigUI, type AppSection, type Palette, type Theme } from '../../configStore';
import { useStore } from '../../store';
import { computerStatusText } from '../DetailsPanel';
import { Icon } from '../Icon';
import { ToolkitLogo } from '../ToolkitLogo';
import { Glyph } from './glyphs';
import { ConfirmButton } from './ui';
import { WikiSection } from './WikiSection';
import { ModelsSection } from './ModelsSection';
import { SkillsSection } from './SkillsSection';
import { AvatarsSection } from './AvatarsSection';
import { PersonasSection } from './PersonasSection';
import { BackupsSection } from './BackupsSection';
import { GrokPanelSection } from './GrokPanelSection';
import { AuditSection } from './AuditSection';
import { MySignIns } from './MySignIns';
import { MyKeys } from './MyKeys';

const SECTIONS: { id: AppSection; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'computer', label: 'Computer' },
  { id: 'subscriptions', label: 'Subscriptions' },
  { id: 'models', label: 'Models' },
  { id: 'skills', label: 'Skills' },
  { id: 'avatars', label: 'Avatars' },
  { id: 'personas', label: 'Personas' },
  { id: 'wiki', label: 'Wiki' },
  { id: 'permissions', label: 'Permissions' },
  { id: 'apps', label: 'Connected apps' },
  { id: 'backups', label: 'Backups' },
  { id: 'audit', label: 'Activity log' },
  { id: 'bridge', label: 'Grok Bot bridge' },
  { id: 'account', label: 'Account' },
];

/** Full-window settings page, opened from the account menu. */
export function AppSettings() {
  const section = useConfigUI((s) => s.appSettings);
  const skillsBotId = useConfigUI((s) => s.skillsBotId);
  const close = useConfigUI((s) => s.closeAppSettings);
  const open = useConfigUI((s) => s.openAppSettings);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('.modal-root')) { e.preventDefault(); close(); } };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [close]);
  if (!section) return null;
  return createPortal(
    <div className="app-settings" role="dialog" aria-modal="true" aria-label="Settings">
      <aside className="app-settings__nav">
        <button type="button" className="app-settings__back" onClick={close}><Glyph name="arrow_left" size={14} /> Back to Bots</button>
        <div className="app-settings__heading">Settings</div>
        {SECTIONS.map((s) => (
          <button key={s.id} type="button" className={`cfg-nav__item${section === s.id ? ' is-active' : ''}`} onClick={() => open(s.id)} aria-current={section === s.id || undefined}>
            {s.label}
          </button>
        ))}
      </aside>
      <div className="app-settings__main">
        <button type="button" className="app-settings__close icon-btn" onClick={close} aria-label="Close settings" title="Close (Esc)"><Icon name="close" opacity={0.8} /></button>
        <div className="app-settings__page">
          {section === 'general' && <GeneralSection />}
          {section === 'computer' && <ComputerSection />}
          {section === 'subscriptions' && <SubscriptionsSection />}
          {section === 'models' && <ModelsSection />}
          {section === 'skills' && <SkillsSection initialBotId={skillsBotId} />}
          {section === 'avatars' && <AvatarsSection />}
          {section === 'personas' && <PersonasSection />}
          {section === 'wiki' && <WikiSection />}
          {section === 'permissions' && <PermissionsSection />}
          {section === 'apps' && <AppsSection />}
          {section === 'backups' && <><PageHead title="Backups" sub="Your bots’ memory, Hindsight banks, threads and skills, saved to a private GitHub repo in your own account." /><BackupsSection /></>}
          {section === 'audit' && <><PageHead title="Activity log" sub="Everything your bots did: each run, tool call, approval, message between bots, subagent and Grok Bot job." /><AuditSection /></>}
          {section === 'bridge' && <><PageHead title="Grok Bot bridge" sub="Read-only: what each bridge job asked, what the bot answered, and what was delivered." /><GrokPanelSection /></>}
          {section === 'account' && <AccountSection />}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function PageHead({ title, sub }: { title: string; sub?: string }) {
  return (
    <div className="app-settings__head">
      <h1>{title}</h1>
      {sub && <p>{sub}</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------

function ThemeTile({ value, label, current, onPick }: { value: Theme; label: string; current: Theme; onPick: (t: Theme) => void }) {
  return (
    <button type="button" role="radio" aria-checked={current === value} className={`theme-tile${current === value ? ' is-active' : ''}`} onClick={() => onPick(value)}>
      <span className={`theme-tile__art is-${value}`} aria-hidden>
        <span className="theme-tile__side" />
        <span className="theme-tile__pane"><i /><i /><b /></span>
      </span>
      <span className="theme-tile__label">{label}</span>
    </button>
  );
}

function PaletteTile({ p, current, onPick }: { p: (typeof PALETTES)[number]; current: Palette; onPick: (id: Palette) => void }) {
  const art = { '--l-side': p.light.side, '--l-pane': p.light.pane, '--l-ink': p.light.ink, '--l-bubble': p.light.bubble, '--d-side': p.dark.side, '--d-pane': p.dark.pane, '--d-accent': p.dark.accent } as CSSProperties;
  return (
    <button type="button" role="radio" aria-checked={current === p.id} className={`palette-tile${current === p.id ? ' is-active' : ''}`} onClick={() => onPick(p.id)}>
      <span className="palette-tile__art" style={art} aria-hidden>
        <span className="palette-tile__side" />
        <span className="palette-tile__pane"><i /><i /><b /></span>
      </span>
      <span className="palette-tile__label">{p.label}</span>
    </button>
  );
}

function GeneralSection() {
  const theme = useConfigUI((s) => s.theme);
  const setTheme = useConfigUI((s) => s.setTheme);
  const palette = useConfigUI((s) => s.palette);
  const setPalette = useConfigUI((s) => s.setPalette);
  return (
    <>
      <PageHead title="General" />
      <section className="cfg-section">
        <div className="cfg-section__label">Theme</div>
        <div className="theme-tiles" role="radiogroup" aria-label="Theme">
          <ThemeTile value="system" label="System" current={theme} onPick={setTheme} />
          <ThemeTile value="light" label="Light" current={theme} onPick={setTheme} />
          <ThemeTile value="dark" label="Dark" current={theme} onPick={setTheme} />
        </div>
        <div className="cfg-field__hint">System follows your device’s light or dark setting.</div>
      </section>
      <section className="cfg-section">
        <div className="cfg-section__label">Colour</div>
        <div className="palette-tiles" role="radiogroup" aria-label="Colour">
          {PALETTES.map((p) => <PaletteTile key={p.id} p={p} current={palette} onPick={setPalette} />)}
        </div>
        <div className="cfg-field__hint">Each colour has a light and a dark look and follows the theme above. Bots keep their own colours.</div>
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------

const screenLabel = (id: string) => (id === 'default' ? 'Main screen' : `Screen ${Number(id.replace('screen-', '')) - 98 || id}`);

function ComputerSection() {
  const computer = useStore((s) => s.computer);
  const bots = useStore((s) => s.bots);
  const [details, setDetails] = useState<ComputerDetails | null>(null);
  const [busy, setBusy] = useState<'wake' | 'sleep' | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const load = useCallback(() => { configApi.computerDetails().then(setDetails).catch(() => {}); }, []);
  useEffect(() => { load(); }, [load, computer?.status, computer?.screens.length]);

  const status = computer?.status ?? details?.computer.status;
  const running = status === 'running';
  const transitioning = status === 'starting' || status === 'resuming' || status === 'creating' || status === 'suspending';
  const act = async (kind: 'wake' | 'sleep') => {
    setBusy(kind); setNote(null);
    try { kind === 'wake' ? await configApi.wake() : await configApi.sleep(); }
    catch (e) { setNote((e as Error).message); }
    finally { setBusy(null); }
  };
  const byId = new Map(bots.map((b) => [b.id, b]));
  // The server says how many screens the computer can hold; 4 until it does.
  const maxScreens = computer?.maxScreens ?? details?.computer.maxScreens ?? 4;

  return (
    <>
      <PageHead title="Computer" sub="Your Bots share one cloud computer. Each Bot works on its own screen." />
      <section className="cfg-section">
        <div className="cfg-card">
          <div className="cfg-row">
            <span className={`computer-status-dot is-${running ? 'on' : transitioning ? 'busy' : 'off'}`} aria-hidden />
            <div className="cfg-row__text">
              <div className="cfg-row__title">Bots’ computer · {computerStatusText(computer ?? null)}</div>
              <div className="cfg-row__sub">
                {details ? `Goes to sleep after ${details.hibernation.idleMinutes} idle minutes when nobody is watching. Starts again on its own once a Bot has work.` : 'Checking…'}
              </div>
            </div>
            {running || status === 'suspending' ? (
              <button type="button" className="cfg-btn cfg-btn--secondary" disabled={!running || !!busy} onClick={() => act('sleep')}>{busy === 'sleep' || status === 'suspending' ? 'Going to sleep…' : 'Sleep'}</button>
            ) : (
              <button type="button" className="cfg-btn cfg-btn--primary" disabled={transitioning || !!busy} onClick={() => act('wake')}>{busy === 'wake' || transitioning ? 'Waking…' : 'Wake'}</button>
            )}
          </div>
          {computer?.error && status === 'error' && <div className="cfg-error cfg-error--inset">{computer.error}</div>}
          {note && <div className="cfg-error cfg-error--inset">{note}</div>}
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Screens in use{details && maxScreens ? ` · ${details.screens.length} of ${maxScreens}` : ''}</div>
        <div className="cfg-card">
          {!details ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : details.screens.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">No Bot has used the computer yet.</div>
          ) : details.screens.map((s) => {
            const bot = byId.get(s.botId);
            return (
              <div key={s.botId} className="cfg-row">
                {bot ? <BotAvatarFor bot={bot} size={28} /> : <span className="cfg-row__ph" />}
                <div className="cfg-row__text">
                  <div className="cfg-row__title">{bot?.name ?? 'Removed Bot'}</div>
                  <div className="cfg-row__sub">{screenLabel(s.screenId)} · used {relativeShort(s.lastUsedAt) === 'now' ? 'just now' : `${relativeShort(s.lastUsedAt)}${/^\d/.test(relativeShort(s.lastUsedAt)) ? ' ago' : ''}`}</div>
                </div>
                <ConfirmButton
                  className="cfg-btn cfg-btn--secondary"
                  confirmLabel="Reset screen"
                  disabled={!running}
                  title={running ? 'Closes everything open on this screen' : 'Wake the computer first'}
                  onConfirm={async () => { try { await configApi.resetScreen(s.botId); setNote(null); load(); } catch (e) { setNote((e as Error).message); } }}
                >
                  Reset
                </ConfirmButton>
              </div>
            );
          })}
        </div>
        <div className="cfg-field__hint">Reset closes every window on that Bot’s screen, so it starts clean next time.{maxScreens ? ` Up to ${maxScreens} Bots can have a screen at once${details && details.screens.length >= maxScreens ? '; reset one to free it for another Bot' : ''}.` : ''}</div>
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------

const shortDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

/** "Codex and Hermes", "Codex, Hermes and Pi". */
const listNames = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/** API keys for model providers: paste once, and every Hermes bot can use that provider. */
function ApiKeysSection({ onChanged }: { onChanged: () => void }) {
  const [data, setData] = useState<KeyList | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const read = useCallback(() => { setFailed(false); configApi.providerKeys().then(setData).catch(() => setFailed(true)); }, []);
  useEffect(() => { read(); }, [read]);
  if (failed) return <section className="cfg-section"><div className="cfg-card"><div className="cfg-empty cfg-empty--flat">Couldn’t read the API keys. <button type="button" className="link-btn link-btn--small" onClick={read}>Try again</button></div></div></section>;
  if (!data?.manage) return null;
  const run = async (id: string, work: () => Promise<KeyList>) => {
    setBusy(id); setError(null);
    try {
      const next = await work();
      setData({ ...next, manage: true });
      setDrafts((d) => ({ ...d, [id]: '' }));
      if (next.failed) setError(`${next.failed} agent${next.failed === 1 ? '' : 's'} could not be updated. See the server log.`);
      onChanged();
    } catch (e) { setError(e instanceof Error ? e.message : 'That did not work'); }
    finally { setBusy(null); }
  };
  return (
    <section className="cfg-section">
      <div className="cfg-section__label">API keys</div>
      <div className="cfg-card">
        {error && <div className="card__error" role="alert">{error}</div>}
        {data.providers.map((p) => (
          <form key={p.id} className="cfg-row cfg-key" onSubmit={(e) => { e.preventDefault(); const key = (drafts[p.id] ?? '').trim(); if (key) run(p.id, () => configApi.saveProviderKey(p.id, key)); }}>
            <span className={`computer-status-dot is-${p.saved ? 'on' : 'off'}`} aria-hidden />
            <div className="cfg-row__text">
              <div className="cfg-row__title">{p.name}{p.saved ? ' · Key saved' : ''}</div>
              <div className="cfg-row__sub">{p.note} <a href={p.keyUrl} target="_blank" rel="noreferrer noopener">Get a key</a></div>
            </div>
            <div className="cfg-key__actions">
              <input className="text-input cfg-key__input" type="password" autoComplete="off" spellCheck={false} value={drafts[p.id] ?? ''} onChange={(e) => setDrafts((d) => ({ ...d, [p.id]: e.target.value }))} placeholder={p.saved ? 'Paste a new key' : 'Paste key'} aria-label={`${p.name} API key`} />
              <button type="submit" className="cfg-btn cfg-btn--primary" disabled={busy !== null || !(drafts[p.id] ?? '').trim()}>{busy === p.id ? 'Working…' : 'Save'}</button>
              {p.saved && <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy !== null} onClick={() => { if (window.confirm(`Remove the ${p.name} key from every bot?`)) run(p.id, () => configApi.removeProviderKey(p.id)); }}>Remove</button>}
            </div>
          </form>
        ))}
      </div>
      <div className="cfg-field__hint">Keys go to your main Bot and every Bot that runs on Hermes; pick each Bot’s model in its Engine panel. Bots restart once idle to read a change, and your main Bot reads it when its agent next restarts. A Bot with a terminal on the computer could read a saved key. Pi, OpenCode and the DeepSeek Harness read them too; Codex and Claude Code keep their sign-ins.</div>
    </section>
  );
}

function SubscriptionsSection() {
  const [data, setData] = useState<{ subscriptions: Subscription[]; local: boolean; own?: boolean } | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => { setFailed(false); configApi.subscriptions().then(setData).catch(() => setFailed(true)); }, []);
  useEffect(() => { load(); }, [load]);

  return (
    <>
      <PageHead title="Subscriptions" sub={data?.own ? 'Your own model plans: sign in to Claude, ChatGPT or Grok, or add API keys, for your Bots.' : 'The model plans and keys on your Bots’ computer, and which agent programs use each one.'} />
      {data?.own ? <><MySignIns /><MyKeys /></> : <>
      <ApiKeysSection onChanged={load} />
      <section className="cfg-section">
        <div className="cfg-card">
          {failed ? (
            <div className="cfg-empty cfg-empty--flat">Couldn’t read the subscriptions. <button type="button" className="link-btn link-btn--small" onClick={load}>Try again</button></div>
          ) : !data ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : !data.local ? (
            <div className="cfg-empty cfg-empty--flat">Subscriptions show once the app runs on the Bots’ computer.</div>
          ) : data.subscriptions.map((s) => {
            const on = s.harnesses.filter((h) => h.signedIn === true).map((h) => h.name);
            const off = s.harnesses.filter((h) => h.signedIn === false).map((h) => h.name);
            const unknown = s.harnesses.filter((h) => h.signedIn === null).map((h) => h.name);
            const plan = s.plan ?? (on.length === 0 ? null : s.kind === 'api_key' ? 'API key' : 'Signed in');
            const detail = [
              s.renews ? `Paid through ${shortDate(s.renews)}` : null,
              on.length ? `Signed in on ${listNames(on)}` : null,
              off.length ? `Not signed in on ${listNames(off)}` : null,
              unknown.length ? `${listNames(unknown)} not answering` : null,
            ].filter(Boolean).join(' · ');
            return (
              <div key={s.id} className="cfg-row">
                <span className={`computer-status-dot is-${on.length ? 'on' : 'off'}`} aria-hidden />
                <div className="cfg-row__text">
                  <div className="cfg-row__title">{s.name}{plan ? ` · ${plan}` : ''}</div>
                  <div className="cfg-row__sub">{detail || 'Not signed in'}</div>
                </div>
              </div>
            );
          })}
        </div>
        <div className="cfg-field__hint">Hermes here means your main Bot’s agent; other Bots keep their own sign-ins. To sign in or switch accounts, use Sign in on the computer below. Plans are read from each program’s own sign-in on the computer; tokens never leave it.</div>
      </section>
      {data?.local && <MySignIns computer onChanged={load} />}
      </>}
    </>
  );
}

// ---------------------------------------------------------------------------

function humanizeTool(slug: string): { app: string; action: string } {
  const parts = slug.split(/[_:]/).filter(Boolean);
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
  if (parts.length < 2) return { app: cap(slug), action: '' };
  return { app: cap(parts[0]), action: cap(parts.slice(1).join(' ')) };
}

function PermissionsSection() {
  const [policies, setPolicies] = useState<{ tool: string; mode: string }[] | null>(null);
  const load = useCallback(() => { configApi.policies().then((r) => setPolicies(r.policies)).catch(() => setPolicies([])); }, []);
  useEffect(() => { load(); }, [load]);
  return (
    <>
      <PageHead title="Permissions" sub="Actions your Bots can take without asking first. Remove one and they’ll ask again next time." />
      <section className="cfg-section">
        <div className="cfg-card">
          {policies === null ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : policies.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">Nothing here yet. When you choose “Always allow” on an approval, it shows up here.</div>
          ) : policies.map((p) => {
            const h = humanizeTool(p.tool);
            return (
              <div key={p.tool} className="cfg-row">
                <div className="cfg-row__text">
                  <div className="cfg-row__title">{h.app}{h.action ? ` · ${h.action}` : ''}</div>
                  <div className="cfg-row__sub">{p.mode === 'always_allow' ? 'Always allowed' : p.mode === 'blocked' ? 'Never allowed' : 'Asks first'} · <code className="cfg-code">{p.tool}</code></div>
                </div>
                <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => configApi.deletePolicy(p.tool).then(load).catch(() => {})}>Ask again</button>
              </div>
            );
          })}
        </div>
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------

function AppsSection() {
  const version = useStore((s) => s.connectionsVersion);
  const [apps, setApps] = useState<Toolkit[] | null>(null);
  useEffect(() => { configApi.connectedApps().then((r) => setApps(r.connectedApps ?? [])).catch(() => setApps([])); }, [version]);
  const openApps = () => { useConfigUI.getState().closeAppSettings(); useStore.getState().setModal('apps'); };
  return (
    <>
      <PageHead title="Connected apps" sub="Apps your Bots can use for you, like email, calendar and docs." />
      <section className="cfg-section">
        <div className="cfg-card">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">{apps === null ? 'Checking…' : apps.length ? `${apps.length} app${apps.length === 1 ? '' : 's'} connected` : 'No apps connected yet'}</div>
              <div className="cfg-row__sub">Bots ask before doing anything that changes data in an app.</div>
            </div>
            <button type="button" className="cfg-btn cfg-btn--primary" onClick={openApps}>{apps?.length ? 'Manage apps' : 'Connect apps'}</button>
          </div>
          {apps?.map((a) => (
            <div key={a.slug} className="cfg-row">
              <ToolkitLogo name={a.name} logo={a.logo} size={28} radius={7} />
              <div className="cfg-row__text">
                <div className="cfg-row__title">{a.name}</div>
                {a.description && <div className="cfg-row__sub">{a.description}</div>}
              </div>
              <span className="cfg-chip">Connected</span>
            </div>
          ))}
        </div>
      </section>
      <MacroSection />
    </>
  );
}

/**
 * Macro (macro.com) for every bot, through Macro's own MCP server. One sign-in is shared by all bots. Macro's
 * sign-in ends on a 127.0.0.1 address the browser cannot open; the person pastes that address back here.
 */
function MacroSection() {
  const [st, setSt] = useState<Awaited<ReturnType<typeof configApi.macroStatus>> | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [pasted, setPasted] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = () => { configApi.macroStatus().then(setSt).catch(() => setSt(null)); };
  useEffect(load, []);
  if (!st?.enabled) return null;

  const start = async () => {
    setBusy(true); setError(null); setPasted('');
    try { setLink((await configApi.macroLogin()).url); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not start the Macro sign-in'); }
    finally { setBusy(false); }
  };
  const finish = async () => {
    setBusy(true); setError(null);
    try { setSt(await configApi.macroLoginFinish(pasted.trim())); setLink(null); setPasted(''); }
    catch (e) { setError(e instanceof Error ? e.message : 'Macro sign-in did not finish'); }
    finally { setBusy(false); }
  };
  const cancel = () => { configApi.macroLoginCancel().catch(() => {}); setLink(null); setPasted(''); setError(null); };

  return (
    <section className="cfg-section">
      <div className="cfg-section__label">Macro</div>
      <div className="cfg-card">
        <div className="cfg-row">
          <div className="cfg-row__text">
            <div className="cfg-row__title">Macro CRM, email and docs</div>
            <div className="cfg-row__sub">Every bot uses your macro.com workspace through Macro’s own connector, with one shared sign-in. Reading runs straight away; anything that changes or sends asks you first.</div>
          </div>
          {st.signedIn && !link ? <span className="cfg-chip">Connected</span> : null}
          {!link && <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={start}>{busy ? 'Starting…' : st.signedIn ? 'Sign in again' : 'Sign in to Macro'}</button>}
        </div>
        {link && (
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">1. Approve in Macro</div>
              <div className="cfg-row__sub">Open this in the browser where you’re signed in to macro.com, then approve.</div>
              <a className="cfg-btn cfg-btn--primary macro-open" href={link} target="_blank" rel="noreferrer noopener">Open Macro sign-in</a>
              <div className="cfg-row__title macro-step">2. Paste the address you land on</div>
              <div className="cfg-row__sub">Your browser shows “can’t connect” at an address starting with http://127.0.0.1:…/callback?code=. That’s expected: copy the whole address and paste it here (within 30 minutes).</div>
              <form className="team-add" onSubmit={(e) => { e.preventDefault(); if (pasted.trim()) finish(); }}>
                <input className="text-input" placeholder="http://127.0.0.1:…/callback?code=…" value={pasted} onChange={(e) => setPasted(e.target.value)} aria-label="Address from Macro sign-in" />
                <button type="submit" className="cfg-btn" disabled={busy || !pasted.trim()}>{busy ? 'Finishing…' : 'Finish'}</button>
                <button type="button" className="cfg-btn cfg-btn--secondary" onClick={cancel}>Cancel</button>
              </form>
            </div>
          </div>
        )}
        {error && <div className="cfg-row"><div className="card__error" role="alert">{error}</div></div>}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------

function AccountSection() {
  const user = useStore((s) => s.user);
  const [busy, setBusy] = useState(false);
  const initials = (user?.name ?? user?.email ?? '?').trim().split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
  return (
    <>
      <PageHead title="Account" />
      <section className="cfg-section">
        <div className="cfg-card">
          <div className="cfg-row">
            <span className="account__initials">{initials}</span>
            <div className="cfg-row__text">
              <div className="cfg-row__title">{user?.name}</div>
              <div className="cfg-row__sub">{user?.email}</div>
            </div>
            <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={async () => { setBusy(true); await configApi.logout().catch(() => {}); location.reload(); }}>
              {busy ? 'Signing out…' : 'Sign out'}
            </button>
          </div>
        </div>
      </section>
      <TeamMembersSection />
    </>
  );
}

/**
 * People who share this workspace: they sign in with their own account but see and use the same bots, chats,
 * tasks and connected apps. Only the owner adds or removes them; a member just sees whose workspace it is.
 */
function TeamMembersSection() {
  const [state, setState] = useState<Awaited<ReturnType<typeof configApi.teamMembers>> | null>(null);
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ error?: string; ok?: string } | null>(null);
  const load = () => { configApi.teamMembers().then(setState).catch(() => setState(null)); };
  useEffect(load, []);
  if (!state) return null;

  const add = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await configApi.addTeamMember(email.trim());
      setEmail('');
      setMsg({ ok: `${r.member.name} joined.${r.botsMoved ? ` Their ${r.botsMoved === 1 ? 'bot' : `${r.botsMoved} bots`} moved into this workspace.` : ''}` });
      load();
    } catch (e) { setMsg({ error: e instanceof Error ? e.message : 'Could not add them' }); }
    finally { setBusy(false); }
  };
  const remove = async (id: string, name: string) => {
    if (!confirm(`Remove ${name} from this workspace? What they made stays here.`)) return;
    await configApi.removeTeamMember(id).catch(() => {});
    load();
  };

  return (
    <section className="cfg-section">
      <div className="cfg-section__label">Team members</div>
      {!state.owner ? (
        <div className="cfg-card"><div className="cfg-row"><div className="cfg-row__text">
          <div className="cfg-row__title">You’re in {state.workspaceOwner ?? 'the owner'}’s workspace</div>
          <div className="cfg-row__sub">You share their bots, chats, tasks and connected apps. Your messages show your name.</div>
        </div></div></div>
      ) : (
        <div className="cfg-card">
          {state.members.map((m) => (
            <div key={m.id} className="cfg-row">
              <div className="cfg-row__text">
                <div className="cfg-row__title">{m.name}</div>
                <div className="cfg-row__sub">{m.email}</div>
              </div>
              <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => remove(m.id, m.name)}>Remove</button>
            </div>
          ))}
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Add a teammate</div>
              <div className="cfg-row__sub">They sign in once with their own account first (their email must be allowed). Their bots then move in here and they share everything in this workspace.</div>
              <form className="team-add" onSubmit={(e) => { e.preventDefault(); if (email.trim()) add(); }}>
                <input className="text-input" type="email" placeholder="teammate@example.com" value={email} onChange={(e) => setEmail(e.target.value)} aria-label="Teammate's email" />
                <button type="submit" className="cfg-btn" disabled={busy || !email.trim()}>{busy ? 'Adding…' : 'Add'}</button>
              </form>
              {msg?.error && <div className="card__error" role="alert">{msg.error}</div>}
              {msg?.ok && <div className="cfg-row__sub" role="status">{msg.ok}</div>}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
