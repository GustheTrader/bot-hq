import { useCallback, useEffect, useRef, useState } from 'react';
import { configApi, type BackupConfig, type BackupStatus } from '../../lib/configApi';
import { relativeShort } from '../../lib/time';
import { ConfirmButton } from './ui';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const INCLUDE: { key: keyof BackupConfig['include']; label: string; sub: string }[] = [
  { key: 'memory', label: 'Memories', sub: 'What each bot has been told to remember.' },
  { key: 'hindsight', label: 'Hindsight memory banks', sub: 'Each bot’s, team’s and workspace’s bank, as linked notes (opens in Obsidian).' },
  { key: 'threads', label: 'Threads', sub: 'Each bot’s and team’s chat, one file per month.' },
  { key: 'skills', label: 'Skills', sub: 'Each bot’s own skills.' },
  { key: 'trace', label: 'Trace', sub: 'Each bot’s chats plus every tool step it took, one file per month (tool arguments are left out).' },
];
const hourLabel = (h: number) => new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: 'numeric' });
const browserTz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };
const errText = (e: unknown, f: string) => (e instanceof Error && e.message ? e.message : f);

/**
 * Settings → Backups: back up every bot's memory, Hindsight banks, threads and skills to a private GitHub repo in
 * the person's own GitHub account, on a schedule they choose or on demand.
 */
export function BackupsSection() {
  const [st, setSt] = useState<BackupStatus | null>(null);
  const [form, setForm] = useState<BackupConfig | null>(null);
  const [dirty, setDirtyState] = useState(false);
  // Read by load(), which may finish after the person started editing: never overwrite unsaved edits.
  const dirtyRef = useRef(false);
  const setDirty = (d: boolean) => { dirtyRef.current = d; setDirtyState(d); };
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const s = await configApi.backups();
      setSt(s);
      setForm((f) => (f && dirtyRef.current ? f : { ...s.config, timezone: s.config.schedule === 'off' && s.config.timezone === 'UTC' ? browserTz() : s.config.timezone }));
    } catch (e) { setError(errText(e, 'Could not load backups')); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // While GitHub is waiting for the code, or a backup is running, check again every few seconds.
  const waiting = st?.device.state === 'waiting' || st?.running;
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => { void load(); }, 3000);
    return () => clearInterval(t);
  }, [waiting, load]);

  const act = async (name: string, fn: () => Promise<unknown>) => {
    setBusy(name); setError(null);
    try { await fn(); } catch (e) { setError(errText(e, 'That did not work')); }
    setBusy(null);
    await load();
  };
  const edit = (patch: Partial<BackupConfig>) => { setForm((f) => (f ? { ...f, ...patch } : f)); setDirty(true); };
  const save = () => act('save', async () => { if (form) setSt(await configApi.saveBackups(form)); setDirty(false); });

  if (!st || !form) return <section className="cfg-section"><div className="cfg-row__sub">{error ?? 'Loading…'}</div></section>;
  const dev = st.device;

  return (
    <>
      <section className="cfg-section">
        <div className="cfg-section__label">GitHub account</div>
        <div className="cfg-card">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">{st.connected ? `Connected as @${st.connected}` : 'Connect your GitHub account'}</div>
              <div className="cfg-row__sub">Backups go to a private repo in your own GitHub account. Bot HQ never sees your GitHub password or token: GitHub’s own sign-in keeps it on the computer, for your backups only.</div>
            </div>
            {st.connected ? (
              <ConfirmButton confirmLabel="Disconnect GitHub?" className="cfg-btn cfg-btn--secondary" disabled={st.running || !!busy} title={st.running ? 'Wait for the backup that is running to finish' : undefined} onConfirm={() => act('disconnect', () => configApi.backupDisconnect())}>Disconnect</ConfirmButton>
            ) : dev.state !== 'waiting' && (
              <button type="button" className="cfg-btn cfg-btn--primary" disabled={!!busy} onClick={() => act('connect', () => configApi.backupConnect())}>{busy === 'connect' ? 'Starting…' : 'Connect GitHub'}</button>
            )}
          </div>
          {!st.connected && dev.state === 'waiting' && (
            <div className="cfg-row">
              <div className="cfg-row__text">
                <div className="cfg-row__title">Enter this code on GitHub</div>
                <div className="bk-code" aria-label="One-time code">{dev.code}</div>
                <div className="cfg-row__sub">Open GitHub’s device page, sign in if asked, type the code and approve. This page notices when you’re done.</div>
                <div className="bk-actions">
                  <a className="cfg-btn cfg-btn--primary" href={dev.url} target="_blank" rel="noreferrer noopener">Open github.com/login/device</a>
                  <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => act('cancel', () => configApi.backupConnectCancel())}>Cancel</button>
                </div>
              </div>
            </div>
          )}
          {!st.connected && (
            <div className="cfg-row">
              <div className="cfg-row__text">
                <div className="cfg-row__title">No GitHub account yet?</div>
                <div className="cfg-row__sub">Create one on GitHub (it’s free), then come back and press Connect GitHub. GitHub asks you to verify your email and that you’re a person, so the sign-up happens on their site.</div>
              </div>
              <a className="cfg-btn cfg-btn--secondary" href="https://github.com/signup" target="_blank" rel="noreferrer noopener">Create a GitHub account</a>
            </div>
          )}
          {dev.state === 'error' && <div className="cfg-row"><div className="card__error" role="alert">{dev.error}</div></div>}
        </div>
      </section>

      {/* Locked while saving, so an edit made meanwhile can't be marked saved without being sent. */}
      <fieldset className="bk-fieldset" disabled={busy === 'save'}>
      <section className="cfg-section">
        <div className="cfg-section__label">What to back up</div>
        <div className="cfg-card">
          <div className="cfg-row bk-repo-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Repository</div>
              <div className="cfg-row__sub">One private repo for all your bots, a folder per bot. Made for you on the first backup; a public repo is never used.</div>
            </div>
            <input className="text-input bk-repo" value={form.repo} onChange={(e) => edit({ repo: e.target.value })} aria-label="Repository name" spellCheck={false} />
          </div>
          {INCLUDE.map((i) => (
            <label key={i.key} className="cfg-row bk-check">
              <input type="checkbox" checked={form.include[i.key]} onChange={(e) => edit({ include: { ...form.include, [i.key]: e.target.checked } })} />
              <span className="cfg-row__text">
                <span className="cfg-row__title">{i.label}</span>
                <span className="cfg-row__sub">{i.sub}</span>
              </span>
            </label>
          ))}
          <div className="cfg-row"><div className="cfg-row__sub">Each bot’s settings and instructions are always included. Lines that look like a key or token are left out.</div></div>
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Push schedule</div>
        <div className="cfg-card">
          <div className="cfg-row bk-schedule">
            <select className="text-input" value={form.schedule} onChange={(e) => edit({ schedule: e.target.value as BackupConfig['schedule'] })} aria-label="How often">
              <option value="off">Only when I press Back up now</option>
              <option value="hourly">Every hour</option>
              <option value="daily">Every day</option>
              <option value="weekly">Every week</option>
            </select>
            {form.schedule === 'weekly' && (
              <select className="text-input" value={form.weekday} onChange={(e) => edit({ weekday: Number(e.target.value) })} aria-label="Day">
                {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
              </select>
            )}
            {(form.schedule === 'daily' || form.schedule === 'weekly') && (
              <select className="text-input" value={form.hour} onChange={(e) => edit({ hour: Number(e.target.value) })} aria-label="Time">
                {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>at {hourLabel(h)}</option>)}
              </select>
            )}
            {form.schedule !== 'off' && form.schedule !== 'hourly' && <span className="cfg-row__sub bk-tz">{form.timezone}</span>}
          </div>
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__sub">
                {st.nextAt ? `Next backup ${new Date(st.nextAt).toLocaleString([], { timeZone: st.config.timezone, dateStyle: 'medium', timeStyle: 'short' })} (${st.config.timezone}).` : form.schedule !== 'off' && !st.connected ? 'The schedule starts once GitHub is connected.' : 'No backup is scheduled.'}
              </div>
            </div>
            <button type="button" className="cfg-btn cfg-btn--primary" disabled={!dirty || !!busy} onClick={save}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
          </div>
        </div>
      </section>

      </fieldset>

      <section className="cfg-section">
        <div className="cfg-section__label">Back up now</div>
        <div className="cfg-card">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">
                {st.running ? 'Backing up…' : !st.last ? 'No backup yet' : st.last.status === 'error' ? 'The last backup failed' : st.last.status === 'unchanged' ? `Up to date ${relativeShort(st.last.at)}` : `Backed up ${relativeShort(st.last.at)}`}
              </div>
              <div className="cfg-row__sub">
                {st.last?.status === 'error' ? st.last.error : st.last ? `${st.last.files} files${st.last.commit ? ` · commit ${st.last.commit}` : ''}${st.last.note ? ` · ${st.last.note}` : ''}` : 'Pushes everything above to your repo now.'}
                {st.repoUrl && (st.last?.status === 'ok' || st.last?.status === 'unchanged') && <> · <a href={st.repoUrl} target="_blank" rel="noreferrer noopener">Open the repo</a></>}
              </div>
            </div>
            <button type="button" className="cfg-btn" disabled={!st.connected || st.running || !!busy || dirty} title={dirty ? 'Save your changes first' : !st.connected ? 'Connect GitHub first' : undefined} onClick={() => act('run', () => configApi.backupRun())}>{st.running ? 'Running…' : 'Back up now'}</button>
          </div>
          {error && <div className="cfg-row"><div className="card__error" role="alert">{error}</div></div>}
        </div>
      </section>
    </>
  );
}
