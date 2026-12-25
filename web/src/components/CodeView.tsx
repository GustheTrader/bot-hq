import { useEffect, useState } from 'react';
import { ExternalLink, RotateCw } from 'lucide-react';
import { useConfigUI, type CodeAppId } from '../configStore';
import { api, type CodeAppsResponse } from '../lib/api';

/**
 * Code: T3 Code, OpenCode, herdr, Cloudroom and Pi Roam, each running on the bots' computer and shown here edge to edge. Each tool
 * lives on its own subdomain; opening one asks the server for a one-time pass that signs this browser in there
 * (see server/src/code-apps.ts). A tool opened once stays loaded while you switch tabs, so its session keeps going.
 */
export const CODE_TABS: readonly { id: CodeAppId; name: string; about: string }[] = [
  { id: 't3', name: 'T3 Code', about: 'Coding agent workspace' },
  { id: 'opencode', name: 'OpenCode', about: 'OpenCode in the browser' },
  { id: 'herdr', name: 'herdr', about: 'Every coding agent in one terminal' },
  { id: 'cloudroom', name: 'Cloudroom', about: 'Cloud work on the bots’ computer, off this machine' },
  { id: 'roam', name: 'Pi Roam', about: 'The Pi coding agent’s own workspace, built on Pi Durable' },
];

/** Pi Roam refuses to be shown inside another page, so it opens in a tab of its own, signed in. */
const OWN_TAB: ReadonlySet<CodeAppId> = new Set(['roam']);

/**
 * Code tools on other sites, opened in a new tab. Google AI Studio refuses to be shown inside another page
 * (X-Frame-Options: DENY), so it cannot sit edge to edge like the tools above. Gemini CLI, signed in under
 * Settings → Subscriptions, runs in herdr and as a Bot harness.
 */
export const CODE_LINKS: readonly { id: string; name: string; about: string; url: string }[] = [
  { id: 'aistudio', name: 'Google AI Studio', about: 'Gemini models, prompts and app builds, on Google’s site (opens a new tab)', url: 'https://aistudio.google.com/' },
];

export function CodeView() {
  const active = useConfigUI((s) => s.codeApp);
  const openCode = useConfigUI((s) => s.openCode);
  const [info, setInfo] = useState<CodeAppsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [frames, setFrames] = useState<Partial<Record<CodeAppId, string>>>({});

  useEffect(() => { api.codeApps().then(setInfo).catch((e) => setError(e.message)); }, []);
  useEffect(() => setError(null), [active]); // an error belongs to the tab it happened on
  const app = info?.apps.find((a) => a.id === active);

  // Sign in to the tool the first time its tab is shown (and again after Reload).
  useEffect(() => {
    if (!app?.running || frames[active] || OWN_TAB.has(active)) return;
    let gone = false;
    setError(null);
    api.codeEnter(active).then((r) => { if (!gone) setFrames((f) => ({ ...f, [active]: r.url })); }).catch((e) => { if (!gone) setError(e.message); });
    return () => { gone = true; };
  }, [app, active, frames]);

  const reload = () => {
    setError(null);
    setFrames((f) => { const next = { ...f }; delete next[active]; return next; });
    api.codeApps().then(setInfo).catch((e) => setError(e.message));
  };
  const newTab = async () => {
    // Opened now, while the click still counts, then pointed at the tool once its pass arrives.
    const w = window.open('', '_blank');
    if (!w) { setError('Your browser blocked the new tab. Allow pop-ups for Bot HQ and try again.'); return; }
    w.opener = null; // the tool's page gets no handle back to Bot HQ
    try { const { url } = await api.codeEnter(active); w.location.href = url; } catch (e: any) { w.close(); setError(e.message); }
  };
  const tab = CODE_TABS.find((t) => t.id === active) ?? CODE_TABS[0];

  let notice: string | null = null;
  if (!info && !error) notice = 'Loading…';
  else if (!info) notice = null;
  else if (!info.domain && !info.local) notice = 'The Code tools are not set up on this server yet: they need a domain (CODE_DOMAIN) with t3., opencode., herdr. and cloudroom. pointed at it.';
  else if (!info.owner) notice = 'Only the owner of the bots’ computer, and the accounts the owner allows, can open the Code tools, because they run commands on it.';
  else if (!app) notice = `${tab.name} is not set up on this server.`;
  else if (!app.running) notice = `${tab.name} is not running on ${info.local ? 'this' : 'the'} computer right now. ${info.local && active === 'roam' ? 'Run pi-roam in a terminal, then Reload.' : 'Try Reload in a moment.'}`;
  const ownTab = !notice && !!app && OWN_TAB.has(active);
  // The tools keep their sign-in in browser storage, which browsers only allow inside a page on the same site.
  const home = info?.domain ? `https://hq.${info.domain}/` : null;
  const sameSite = !!info?.domain && (location.hostname === info.domain || location.hostname.endsWith(`.${info.domain}`));

  return (
    <main className="chat buildflow-view code-view">
      <header className="code-view__bar">
        <div className="code-view__tabs" role="group" aria-label="Code tools">
          {CODE_TABS.map((t) => (
            <button key={t.id} type="button" aria-pressed={t.id === active} title={t.about}
              className={`code-view__tab${t.id === active ? ' is-active' : ''}`} onClick={() => openCode(t.id)}>{t.name}</button>
          ))}
          {CODE_LINKS.map((l) => (
            <a key={l.id} className="code-view__tab code-view__tab--link" href={l.url} target="_blank" rel="noreferrer noopener" title={l.about}>
              {l.name} <ExternalLink size={12} aria-hidden />
            </a>
          ))}
        </div>
        <div className="code-view__actions">
          <button type="button" className="code-view__action" onClick={reload} title={`Reload ${tab.name}`} aria-label={`Reload ${tab.name}`}><RotateCw size={15} aria-hidden /></button>
          <button type="button" className="code-view__action" onClick={newTab} disabled={!app?.running} title={`Open ${tab.name} in a new tab`} aria-label={`Open ${tab.name} in a new tab`}><ExternalLink size={15} aria-hidden /></button>
        </div>
      </header>
      {info?.owner && home && !sameSite && (
        <div className="code-view__hint" role="note">
          These tools work inside this page when Bot HQ is opened at <a href={home}>{home.replace(/\/$/, '')}</a>. From this address, use Open in a new tab.
        </div>
      )}
      {error && <div className="code-view__notice code-view__notice--error" role="alert">{error}</div>}
      {notice && !frames[active] && <div className="code-view__notice" role="status">{notice}</div>}
      {ownTab && (
        <div className="code-view__notice">
          <p>{tab.name} is running. It opens in its own tab, because it can’t be shown inside another page.</p>
          <button type="button" className="btn btn--primary" onClick={() => void newTab()}>Open {tab.name}</button>
        </div>
      )}
      {CODE_TABS.map((t) => frames[t.id] && (
        <iframe key={`${t.id}:${frames[t.id]}`} className="buildflow-view__frame" src={frames[t.id]} title={t.name}
          hidden={t.id !== active} allow="clipboard-read; clipboard-write; fullscreen" />
      ))}
    </main>
  );
}
