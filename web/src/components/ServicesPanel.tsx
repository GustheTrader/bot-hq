import { useCallback, useEffect, useState } from 'react';
import { ApiError } from '../lib/api';
import { serviceLine, servicesApi, servicesSummary, serviceTone, STATE_LABEL, viewNow, type ServicesView } from '../lib/services';
import { relativeShort } from '../lib/time';

/**
 * The Services section in GnoesisWork → All work: the apps this server runs or watches (Build-flow, Home Service, Code Mode, Redis),
 * for the computer's owner. Hidden for everyone else and when nothing is supervised (the Zo server today).
 */
export function ServicesPanel() {
  const [view, setView] = useState<ServicesView | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    servicesApi.list().then(
      (v) => { setView(v); setNow(viewNow(v)); },
      (e) => { if (e instanceof ApiError && (e.status === 403 || e.status === 404)) setView(null); },
    );
  }, []);

  useEffect(() => {
    load();
    // Every change arrives as a 'services' event (sent to the owner only).
    const onEvent = (e: Event) => { if ((e as CustomEvent).detail?.type === 'services') load(); };
    window.addEventListener('grokbot:event', onEvent);
    return () => window.removeEventListener('grokbot:event', onEvent);
  }, [load]);

  // The timer keeps uptimes and countdowns current, only while there is something to show: never for someone who is
  // not the owner, nor where nothing is supervised.
  const enabled = !!view?.enabled;
  useEffect(() => {
    if (!enabled) return;
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [enabled, load]);

  if (!view?.enabled) return null;

  const restart = async (name: string) => {
    setBusy(name);
    setError(null);
    try { await servicesApi.restart(name); load(); } catch (e: any) { setError(String(e?.message ?? e)); } finally { setBusy(null); }
  };
  const summary = servicesSummary(view.services);
  const recent = view.events.filter((e) => e.kind === 'restarting' || e.kind === 'unhealthy' || e.kind === 'down').slice(0, 5);

  return (
    <section className="hq-section hq-services" aria-label="Services">
      <div className="section-label section-label--row">
        <span>Services</span>
        {view.services.length > 0 && <span className={`hq-services__pill is-${summary.tone}`}>{summary.text}</span>}
      </div>
      {view.error && <p className="hq-services__error">{view.error}</p>}
      {error && <p className="hq-services__error" role="alert">{error}</p>}
      {view.services.length > 0 && (
        <div className="hq-idle">
          {view.services.map((s) => (
            <div key={s.name} className="hq-services__row">
              <span className={`hq-services__dot is-${serviceTone(s)}`} title={STATE_LABEL[s.state]} aria-hidden />
              <span className="hq-services__body">
                <span className="hq-services__name">{s.label}</span>
                <span className="hq-services__line">{serviceLine(s, now)}</span>
              </span>
              {s.managed && (
                <button type="button" className="hq-services__restart" aria-label={`${busy === s.name ? 'Restarting' : 'Restart'} ${s.label}`} disabled={busy === s.name || s.state === 'restarting'} onClick={() => void restart(s.name)}>
                  {busy === s.name ? 'Restarting…' : 'Restart'}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {recent.length > 0 && (
        <ul className="hq-services__events">
          {recent.map((e) => (
            <li key={`${e.at}-${e.service}-${e.kind}`}>
              <span className="hq-services__when">{relativeShort(e.at, now)}</span> {e.label}: {e.kind === 'restarting' ? 'restart' : e.kind} {e.detail}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
