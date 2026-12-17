import { useMemo, useState } from 'react';
import type { Bot } from '@shared/types';
import { AvatarCropper, readImageFile } from '../../avatar/AvatarCropper';
import { useMyAvatarStore, useMyAvatars } from '../../avatar/myAvatars';
import { configApi } from '../../lib/configApi';
import { useStore } from '../../store';
import { ConfirmButton } from './ui';

/**
 * Settings → Avatars: make an avatar from a description (drawn by an open image model on Cloudflare) or from a
 * photo, crop it to the round frame, and keep it in "My avatars", which every portrait picker offers. An avatar
 * can also go straight onto a bot.
 */

const STYLE_LABEL: Record<string, string> = {
  cosmic: '5th Dimension', portrait: 'Portrait', anime: 'Anime', cyberpunk: 'Cyberpunk', robot: 'Robot', fantasy: 'Fantasy',
};

const errText = (e: unknown, fallback: string) => (e as Error)?.message || fallback;

export function AvatarsSection() {
  const mine = useMyAvatars();
  const generate = useMyAvatarStore((s) => s.generate);
  const loadError = useMyAvatarStore((s) => s.error);
  const add = useMyAvatarStore((s) => s.add);
  const remove = useMyAvatarStore((s) => s.remove);
  const bots = useStore((s) => s.bots);
  const agents = useMemo(() => bots.filter((b: Bot) => b.kind !== 'team'), [bots]);

  const [mode, setMode] = useState<'prompt' | 'upload'>('prompt');
  const [prompt, setPrompt] = useState('');
  const [style, setStyle] = useState('cosmic');
  const [source, setSource] = useState<string | null>(null);
  const [cropped, setCropped] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState<'drawing' | 'saving' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [target, setTarget] = useState('');

  const draw = async () => {
    setBusy('drawing'); setError(null); setNote(null);
    try {
      const r = await configApi.generateAvatar(prompt.trim(), style);
      setSource(r.image);
      if (!name) setName(prompt.trim().split(/\s+/).slice(0, 4).join(' ').slice(0, 60));
    } catch (e) { setError(errText(e, 'Could not draw that avatar')); }
    finally { setBusy(null); }
  };

  const pick = async (file: File) => {
    setError(null); setNote(null);
    try {
      setSource(await readImageFile(file));
      if (!name) setName(file.name.replace(/\.[a-z]+$/i, '').slice(0, 60));
    } catch (e) { setError(errText(e, 'Could not read that file')); }
  };

  const save = async (alsoFor?: Bot) => {
    if (!cropped) return;
    setBusy('saving'); setError(null); setNote(null);
    try {
      const { avatar } = await configApi.saveAvatar(name.trim() || 'My avatar', cropped);
      add(avatar);
      if (alsoFor) await useFor(alsoFor, avatar.image);
      setNote(alsoFor ? `Saved, and ${alsoFor.name} now wears it.` : 'Saved to My avatars. Pick it from any bot’s look.');
      setSource(null); setCropped(null); setName(''); setPrompt('');
    } catch (e) { setError(errText(e, 'Could not save the avatar')); }
    finally { setBusy(null); }
  };

  const useFor = async (bot: Bot, image: string) => {
    const { bot: updated } = await configApi.updateBot(bot.id, { avatarImage: image });
    useStore.setState((s) => ({ bots: s.bots.map((b) => (b.id === updated.id ? { ...b, ...updated } : b)) }));
  };

  const targetBot = agents.find((b) => b.id === target) ?? null;

  return (
    <>
      <div className="app-settings__head">
        <h1>Avatars</h1>
        <p>Make an avatar from a description or a photo. Saved avatars appear under “My avatars” wherever you choose a bot’s look.</p>
      </div>

      <section className="cfg-section">
        <div className="cfg-section__label">Make an avatar</div>
        <div className="cfg-card avatar-maker">
          <div className="avatar-maker__modes" role="tablist" aria-label="How to make it">
            <button type="button" role="tab" aria-selected={mode === 'prompt'} className={`avatar-chip${mode === 'prompt' ? ' is-on' : ''}`} onClick={() => setMode('prompt')}>Describe it</button>
            <button type="button" role="tab" aria-selected={mode === 'upload'} className={`avatar-chip${mode === 'upload' ? ' is-on' : ''}`} onClick={() => setMode('upload')}>Upload a photo</button>
          </div>

          {mode === 'prompt' ? (
            generate && !generate.available ? (
              <div className="cfg-empty cfg-empty--flat avatar-maker__off">
                Drawing from a description isn’t set up on this server yet. It needs a Cloudflare Workers AI key
                (CLOUDFLARE_AI_ACCOUNT_ID and CLOUDFLARE_AI_TOKEN). You can still upload a photo.
              </div>
            ) : (
              <div className="avatar-maker__prompt">
                <textarea
                  className="text-input cfg-textarea" rows={3} maxLength={400} value={prompt}
                  placeholder="e.g. a calm star navigator with silver hair, glowing blue eyes and a nebula behind her"
                  onChange={(e) => setPrompt(e.target.value)} aria-label="Describe the avatar"
                />
                <div className="avatar-maker__styles" role="radiogroup" aria-label="Style">
                  {(generate?.styles ?? Object.keys(STYLE_LABEL)).map((s) => (
                    <button key={s} type="button" role="radio" aria-checked={style === s} className={`avatar-chip${style === s ? ' is-on' : ''}`} onClick={() => setStyle(s)}>
                      {STYLE_LABEL[s] ?? s}
                    </button>
                  ))}
                </div>
                <div>
                  <button type="button" className="cfg-btn cfg-btn--primary" disabled={!prompt.trim() || busy !== null} onClick={() => void draw()}>
                    {busy === 'drawing' ? 'Drawing…' : source && mode === 'prompt' ? 'Draw another' : 'Draw it'}
                  </button>
                </div>
              </div>
            )
          ) : (
            <label className="avatar-maker__upload">
              <span className="cfg-btn cfg-btn--secondary">Choose a photo</span>
              <input type="file" accept="image/jpeg,image/png,image/webp" disabled={busy !== null} onChange={(e) => {
                const f = e.currentTarget.files?.[0];
                e.currentTarget.value = '';
                if (f) void pick(f);
              }} />
              <span className="cfg-row__sub">JPG, PNG or WebP. You can move and zoom it next.</span>
            </label>
          )}

          {source && (
            <div className="avatar-maker__result">
              <AvatarCropper src={source} onChange={setCropped} />
              <div className="avatar-maker__save">
                <input className="text-input" value={name} maxLength={60} placeholder="Name it, e.g. Nova" onChange={(e) => setName(e.target.value)} aria-label="Avatar name" />
                <button type="button" className="cfg-btn cfg-btn--primary" disabled={!cropped || busy !== null} onClick={() => void save()}>
                  {busy === 'saving' ? 'Saving…' : 'Save to My avatars'}
                </button>
                {agents.length > 0 && (
                  <div className="avatar-maker__use">
                    <select className="text-input" value={target} onChange={(e) => setTarget(e.target.value)} aria-label="Bot to give it to">
                      <option value="">Also give it to a bot…</option>
                      {agents.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                    </select>
                    <button type="button" className="cfg-btn cfg-btn--secondary" disabled={!cropped || !targetBot || busy !== null} onClick={() => targetBot && void save(targetBot)}>
                      Save and use
                    </button>
                  </div>
                )}
                <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy !== null} onClick={() => { setSource(null); setCropped(null); }}>Start over</button>
              </div>
            </div>
          )}
          {error && <div className="cfg-row__sub avatar-maker__error" role="alert">{error}</div>}
          {note && <div className="cfg-row__sub avatar-maker__note" role="status">{note}</div>}
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">My avatars{mine.length ? ` · ${mine.length}` : ''}</div>
        <div className="cfg-card">
          {loadError ? (
            <div className="cfg-empty cfg-empty--flat">{loadError}</div>
          ) : mine.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">None yet. Make one above.</div>
          ) : (
            <div className="avatar-gallery">
              {mine.map((a) => (
                <figure key={a.id} className="avatar-gallery__item">
                  <img src={a.image} alt={a.name} width={72} height={72} />
                  <figcaption title={a.name}>{a.name}</figcaption>
                  <div className="avatar-gallery__actions">
                    {agents.length > 0 && (
                      <select className="text-input" value="" aria-label={`Give ${a.name} to a bot`} onChange={async (e) => {
                        const bot = agents.find((b) => b.id === e.target.value);
                        if (!bot) return;
                        setError(null);
                        try { await useFor(bot, a.image); setNote(`${bot.name} now wears ${a.name}.`); } catch (err) { setError(errText(err, 'Could not change that bot')); }
                      }}>
                        <option value="">Use for…</option>
                        {agents.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                      </select>
                    )}
                    <ConfirmButton title={`Delete ${a.name}`} onConfirm={async () => {
                      try { await configApi.deleteAvatar(a.id); remove(a.id); } catch (err) { setError(errText(err, 'Could not delete it')); }
                    }}>Delete</ConfirmButton>
                  </div>
                </figure>
              ))}
            </div>
          )}
        </div>
        <p className="cfg-row__sub">Deleting an avatar here doesn’t change a bot already wearing it.</p>
      </section>
    </>
  );
}
