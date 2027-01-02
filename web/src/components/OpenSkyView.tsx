import { AppWindow, Download, ExternalLink } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';

const REPO = 'https://github.com/saadkamal/opensky';
const VERSION = '0.9.22';
const file = (name: string) => `${REPO}/releases/download/v${VERSION}/Opensky-${VERSION}-${name}`;

type Os = 'windows' | 'mac' | 'linux';
const DOWNLOADS: Record<Os, { name: string; url: string; first?: string }> = {
  windows: { name: 'Windows', url: file('win-x64-Setup.exe'), first: 'Run the installer, then open OpenSky from the Start menu.' },
  mac: { name: 'Mac (Apple silicon)', url: file('mac-arm64.dmg') },
  linux: { name: 'Linux', url: file('linux-x64.AppImage'), first: 'Make the file executable, then run it.' },
};
const ORDER: Os[] = ['windows', 'mac', 'linux'];

/**
 * The computer this page is open on, when its download is certain. Null on phones and tablets, and on a Mac: browsers
 * do not say whether it has an Apple chip (there is no Intel version), and an iPad can call itself a Mac.
 */
function thisComputer(ua = navigator.userAgent): Os | null {
  if (/Android|iPhone|iPad|Mobile/i.test(ua)) return null;
  return /Windows/i.test(ua) ? 'windows' : /Linux|X11/i.test(ua) ? 'linux' : null;
}

/** OpenSky: a desktop agent people install on their own computer, and what the bots can do with it on theirs. */
export function OpenSkyView() {
  const [bots, setBots] = useState<boolean | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => {
    setFailed(false);
    void api.openskyState().then((r) => setBots(r.bots)).catch(() => setFailed(true));
  }, []);
  useEffect(load, [load]);
  const os = thisComputer();
  return (
    <main className="chat opensky">
      <div className="opensky__inner">
        <header className="opensky__head">
          <span className="opensky__mark"><AppWindow size={26} aria-hidden /></span>
          <h1 className="opensky__title">OpenSky</h1>
          <p className="opensky__lead">Control your own computer by talking or typing. OpenSky can open apps, point, click and type in anything on your screen, Bot HQ included.</p>
        </header>

        <section className="opensky__section" aria-labelledby="opensky-mine">
          <h2 id="opensky-mine" className="opensky__h2">On your computer</h2>
          {os ? (
            <>
              <a className="btn btn--primary opensky__get" href={DOWNLOADS[os].url} rel="noreferrer noopener"><Download size={16} aria-hidden /> Download for {DOWNLOADS[os].name}</a>
              <p className="opensky__text">{DOWNLOADS[os].first} Setup tests your microphone and helps you choose an AI.</p>
            </>
          ) : <p className="opensky__text">OpenSky runs on Windows, Linux, and Macs with an Apple chip (M1 or later). Open this page on that computer and choose its download. On a Mac, open the file and drag OpenSky to Applications.</p>}
          <p className="opensky__links">
            {ORDER.filter((o) => o !== os).map((o) => <a key={o} className="link-btn" href={DOWNLOADS[o].url} rel="noreferrer noopener">{DOWNLOADS[o].name}</a>)}
            <a className="link-btn" href={REPO} target="_blank" rel="noreferrer noopener">Guide and source <ExternalLink size={12} aria-hidden /></a>
          </p>
          <div className="opensky__warn" role="note">
            <strong>Before a live conversation, close anything private.</strong> It sends your microphone and the screen you share to the AI company you chose, even while you’re silent. To keep everything on your computer, choose the option to run the AI there during setup.
          </div>
        </section>

        <section className="opensky__section" aria-labelledby="opensky-bots">
          <h2 id="opensky-bots" className="opensky__h2">For your bots</h2>
          {failed ? (
            <p className="opensky__text" role="alert">Couldn’t check this. <button type="button" className="link-btn" onClick={load}>Try again</button></p>
          ) : bots === null ? <p className="opensky__text" role="status">Checking…</p> : bots ? (
            <>
              <p className="opensky__text">Your bots can use OpenSky to read their own screens on the server. Try asking one: “Use OpenSky to tell me what’s on your screen.”</p>
              <p className="opensky__text">They can look and scroll with it, not click or type. Each look sends a picture of that bot’s screen to Ollama Cloud, so the bot asks you first. You can change that under Permissions.</p>
            </>
          ) : <p className="opensky__text">OpenSky isn’t available to this account’s bots.</p>}
        </section>
      </div>
    </main>
  );
}
