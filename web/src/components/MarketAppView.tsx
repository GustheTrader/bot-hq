import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, RotateCw } from 'lucide-react';
import { api } from '../lib/api';

const NAMES = { racewise: 'RaceWise', qs: 'QS.terminal' } as const;

/**
 * RaceWise (horse racing) or QS.terminal (prediction markets), edge to edge. Each runs on the bots' computer at its own
 * subdomain, and a one-time pass signs this browser in there, as for the Code tools (server/src/code-apps.ts).
 * Placing orders in QS.terminal still needs that app's own key: Bot HQ does not hold it.
 */
export function MarketAppView({ id }: { id: keyof typeof NAMES }) {
  const name = NAMES[id];
  const [src, setSrc] = useState<string | null>(null);
  /** CODE_LOCAL: no proxy makes the app frameable, so it opens in its own tab, as in CodeView. */
  const [ownTab, setOwnTab] = useState(false);
  const [notice, setNotice] = useState<string | null>('Loading');

  const load = useCallback(async () => {
    setSrc(null);
    setOwnTab(false);
    setNotice('Loading');
    try {
      const info = await api.codeApps();
      const app = info.apps.find((a) => a.id === id);
      if (!info.owner) return setNotice(`Only the owner of the bots’ computer, and the accounts the owner allows, can open ${name}.`);
      if (!app) return setNotice(`${name} is not set up on this server.`);
      if (!app.running) return setNotice(`${name} is not running on the computer right now. Try Reload in a moment.`);
      if (info.local) { setOwnTab(true); return setNotice(null); }
      const { url } = await api.codeEnter(id);
      setSrc(url);
      setNotice(null);
    } catch (e: any) { setNotice(e.message); }
  }, [id, name]);
  useEffect(() => { void load(); }, [load]);

  const newTab = async () => {
    // Opened now, while the click still counts, then pointed at the app once its pass arrives.
    const w = window.open('', '_blank');
    if (!w) return setNotice('Your browser blocked the new tab. Allow pop-ups for Bot HQ and try again.');
    w.opener = null;
    try { w.location.href = (await api.codeEnter(id)).url; } catch (e: any) { w.close(); setNotice(e.message); }
  };

  return (
    <main className="chat buildflow-view code-view">
      <header className="code-view__bar">
        <span className="code-view__tab is-active">{name}</span>
        <div className="code-view__actions">
          <button type="button" className="code-view__action" onClick={() => void load()} title={`Reload ${name}`} aria-label={`Reload ${name}`}><RotateCw size={15} aria-hidden /></button>
          <button type="button" className="code-view__action" onClick={() => void newTab()} disabled={!src && !ownTab} title={`Open ${name} in a new tab`} aria-label={`Open ${name} in a new tab`}><ExternalLink size={15} aria-hidden /></button>
        </div>
      </header>
      {notice && <div className="code-view__notice" role="status">{notice}</div>}
      {ownTab && (
        <div className="code-view__notice">
          <p>{name} is running. On this computer it opens in its own tab.</p>
          <button type="button" className="btn btn--primary" onClick={() => void newTab()}>Open {name}</button>
        </div>
      )}
      {src && <iframe className="buildflow-view__frame" src={src} title={name} allow="clipboard-read; clipboard-write; fullscreen" />}
    </main>
  );
}
