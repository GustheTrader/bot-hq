import { useEffect, useMemo, useState } from 'react';
import type { Bot, Persona } from '@shared/types';
import { BotAvatarFor, PortraitPresets } from '../../avatar/BotAvatar';
import { useMyAvatars } from '../../avatar/myAvatars';
import { configApi, type PersonaInput } from '../../lib/configApi';
import { personaPatch } from '../../lib/personas';
import { useConfigUI } from '../../configStore';
import { useStore } from '../../store';
import { voiceApi, type VoiceOptions } from '../../voice/api';
import { ConfirmButton, Field } from './ui';

/**
 * Settings → Personas: a saved look (portrait and label), personality (about and instructions) and voice that can
 * be put on any bot. Applying one sends its filled-in fields to PATCH /api/bots/:id; empty fields leave the bot's
 * own as they are, so a persona can be just a look, or just a voice.
 */

const VOICE_FALLBACK: VoiceOptions = {
  voices: ['ara', 'eve', 'leo', 'luna', 'rex', 'sal'].map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1) })),
  languages: [{ code: 'auto', name: 'Auto-detect' }, { code: 'en', name: 'English' }],
  speeds: [0.7, 0.85, 1, 1.15, 1.3, 1.5],
};

type Draft = { name: string; label: string; description: string; instructions: string; avatarImage: string | null; voice: string | null; voiceSpeed: number | null; voiceLanguage: string | null };
const EMPTY: Draft = { name: '', label: '', description: '', instructions: '', avatarImage: null, voice: null, voiceSpeed: null, voiceLanguage: null };

const draftOf = (p: Persona): Draft => ({ name: p.name, label: p.label, description: p.description, instructions: p.instructions, avatarImage: p.avatarImage, voice: p.voice, voiceSpeed: p.voiceSpeed, voiceLanguage: p.voiceLanguage });
const draftFromBot = (b: Bot): Draft => ({
  name: b.name, label: b.label ?? '', description: b.description ?? '', instructions: b.instructions ?? '',
  avatarImage: b.avatarImage ?? null, voice: b.voice || null, voiceSpeed: b.voiceSpeed ?? null, voiceLanguage: b.voiceLanguage || null,
});

const errText = (e: unknown, fallback: string) => (e as Error)?.message || fallback;

export function PersonasSection() {
  const bots = useStore((s) => s.bots);
  const agents = useMemo(() => bots.filter((b) => b.kind !== 'team'), [bots]);
  const [personas, setPersonas] = useState<Persona[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string | null; draft: Draft } | null>(null);
  const [fromBot, setFromBot] = useState('');

  useEffect(() => {
    configApi.personas().then((r) => setPersonas(r.personas)).catch((e) => setLoadError(errText(e, 'Could not load personas')));
  }, []);

  const saved = (p: Persona) => setPersonas((list) => {
    const rest = (list ?? []).filter((x) => x.id !== p.id);
    return [...rest, p].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  });

  return (
    <>
      <div className="app-settings__head">
        <h1>Personas</h1>
        <p>Save a look, a personality and a voice together, then put them on any bot in one step.</p>
      </div>

      {editing ? (
        <PersonaEditor
          key={editing.id ?? 'new'}
          id={editing.id}
          initial={editing.draft}
          onCancel={() => setEditing(null)}
          onSaved={(p) => { saved(p); setEditing(null); }}
        />
      ) : (
        <section className="cfg-section">
          <div className="persona-actions">
            <button type="button" className="cfg-btn cfg-btn--primary" onClick={() => setEditing({ id: null, draft: EMPTY })}>New persona</button>
            {agents.length > 0 && (
              <span className="persona-actions__from">
                <select className="text-input" value={fromBot} onChange={(e) => setFromBot(e.target.value)} aria-label="Bot to copy">
                  <option value="">Start from a bot…</option>
                  {agents.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
                <button type="button" className="cfg-btn cfg-btn--secondary" disabled={!fromBot} onClick={() => {
                  const b = agents.find((x) => x.id === fromBot);
                  if (b) { setEditing({ id: null, draft: draftFromBot(b) }); setFromBot(''); }
                }}>Copy</button>
              </span>
            )}
          </div>
        </section>
      )}

      <section className="cfg-section">
        <div className="cfg-section__label">Your personas{personas?.length ? ` · ${personas.length}` : ''}</div>
        <div className="cfg-card">
          {loadError ? <div className="cfg-empty cfg-empty--flat">{loadError}</div>
            : personas === null ? <div className="cfg-empty cfg-empty--flat">Loading…</div>
            : personas.length === 0 ? <div className="cfg-empty cfg-empty--flat">No personas yet. Make one, or start from a bot you like.</div>
            : personas.map((p) => (
              <PersonaRow
                key={p.id} persona={p} agents={agents}
                onEdit={() => setEditing({ id: p.id, draft: draftOf(p) })}
                onDeleted={() => setPersonas((list) => (list ?? []).filter((x) => x.id !== p.id))}
              />
            ))}
        </div>
      </section>
    </>
  );
}

function PersonaRow({ persona: p, agents, onEdit, onDeleted }: { persona: Persona; agents: Bot[]; onEdit: () => void; onDeleted: () => void }) {
  const [target, setTarget] = useState('');
  const [rename, setRename] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const bot = agents.find((b) => b.id === target) ?? null;
  const patch = personaPatch(p, rename);
  const changes = Object.keys(patch).length;
  const voiceBits = [p.voice && p.voice[0].toUpperCase() + p.voice.slice(1), p.voiceSpeed != null && `${p.voiceSpeed}x`, p.voiceLanguage].filter(Boolean).join(' · ');

  const apply = async () => {
    if (!bot) return;
    setMsg(null);
    try {
      const { bot: updated } = await configApi.updateBot(bot.id, patch);
      useStore.setState((s) => ({ bots: s.bots.map((b) => (b.id === updated.id ? { ...b, ...updated } : b)) }));
      setMsg({ ok: true, text: `${updated.name} is now ${p.name}.` });
      setTarget(''); setRename(false);
    } catch (e) { setMsg({ ok: false, text: errText(e, 'Could not change that bot') }); }
  };

  return (
    <div className="persona-row">
      <BotAvatarFor bot={{ name: p.name, avatarImage: p.avatarImage, avatarShape: 'blob', avatarColor: 'blue', kind: 'agent', isPrimary: false }} size={48} />
      <div className="persona-row__text">
        <div className="persona-row__name">{p.name}{p.label && <span className="persona-row__label"> · {p.label}</span>}</div>
        {p.description && <div className="cfg-row__sub">{p.description}</div>}
        <div className="cfg-row__sub persona-row__meta">
          {[p.instructions && 'Instructions', voiceBits && `Voice: ${voiceBits}`].filter(Boolean).join(' · ') || 'Look only'}
        </div>
        {msg && <div className={`cfg-row__sub ${msg.ok ? 'avatar-maker__note' : 'avatar-maker__error'}`} role={msg.ok ? 'status' : 'alert'}>{msg.text}</div>}
      </div>
      <div className="persona-row__actions">
        {agents.length > 0 && (
          <span className="persona-row__apply">
            <select className="text-input" value={target} onChange={(e) => setTarget(e.target.value)} aria-label={`Bot to put ${p.name} on`}>
              <option value="">Put on a bot…</option>
              {agents.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
            {bot && (
              <>
                <label className="persona-row__rename"><input type="checkbox" checked={rename} onChange={(e) => setRename(e.target.checked)} /> Rename to {p.name}</label>
                <ConfirmButton className="cfg-btn cfg-btn--primary" confirmLabel={`Replace ${bot.name}’s ${changes} setting${changes === 1 ? '' : 's'}`} disabled={!changes} onConfirm={apply}>Apply</ConfirmButton>
              </>
            )}
          </span>
        )}
        <button type="button" className="cfg-btn cfg-btn--secondary" onClick={onEdit}>Edit</button>
        <ConfirmButton title={`Delete ${p.name}`} onConfirm={async () => {
          try { await configApi.deletePersona(p.id); onDeleted(); } catch (e) { setMsg({ ok: false, text: errText(e, 'Could not delete it') }); }
        }}>Delete</ConfirmButton>
      </div>
    </div>
  );
}

function PersonaEditor({ id, initial, onCancel, onSaved }: { id: string | null; initial: Draft; onCancel: () => void; onSaved: (p: Persona) => void }) {
  const [d, setD] = useState<Draft>(initial);
  const [opts, setOpts] = useState<VoiceOptions>(VOICE_FALLBACK);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mine = useMyAvatars();
  const openSettings = useConfigUI((s) => s.openAppSettings);
  useEffect(() => { voiceApi.options().then(setOpts).catch(() => {}); }, []);
  const put = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((x) => ({ ...x, [k]: v }));

  const save = async () => {
    setBusy(true); setError(null);
    const body: PersonaInput = { ...d, name: d.name.trim() };
    try {
      const { persona } = id ? await configApi.updatePersona(id, body) : await configApi.createPersona(body);
      onSaved(persona);
    } catch (e) { setError(errText(e, 'Could not save the persona')); }
    finally { setBusy(false); }
  };

  return (
    <section className="cfg-section">
      <div className="cfg-section__label">{id ? `Edit ${initial.name}` : 'New persona'}</div>
      <div className="cfg-card persona-editor">
        <div className="persona-editor__grid">
          <Field label="Name" htmlFor="persona-name">
            <input id="persona-name" className="text-input" value={d.name} maxLength={60} placeholder="e.g. Nova" onChange={(e) => put('name', e.target.value)} autoFocus />
          </Field>
          <Field label="Label" htmlFor="persona-label" hint="Shown under the name, e.g. a role.">
            <input id="persona-label" className="text-input" value={d.label} maxLength={60} placeholder="e.g. Cosmic Navigator" onChange={(e) => put('label', e.target.value)} />
          </Field>
        </div>

        <div className="persona-editor__part">Look</div>
        <div className="persona-editor__look">
          <BotAvatarFor bot={{ name: d.name || 'Persona', avatarImage: d.avatarImage, avatarShape: 'blob', avatarColor: 'blue', kind: 'agent', isPrimary: false }} size={72} />
          <div className="persona-editor__look-side">
            <div className="cfg-row__sub">{d.avatarImage ? 'This portrait goes on the bot.' : 'No portrait: the bot keeps its own.'}</div>
            {d.avatarImage && <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => put('avatarImage', null)}>Keep the bot’s own</button>}
          </div>
        </div>
        <div className="portrait-picker persona-editor__picker">
          <PortraitPresets value={d.avatarImage} mine={mine} onSelect={(v) => put('avatarImage', v)} onMake={() => openSettings('avatars')} />
        </div>

        <div className="persona-editor__part">Personality</div>
        <Field label="About" htmlFor="persona-about">
          <textarea id="persona-about" className="text-input cfg-textarea" rows={2} maxLength={500} value={d.description} placeholder="What this persona is like, in a line or two." onChange={(e) => put('description', e.target.value)} />
        </Field>
        <Field label="Instructions" htmlFor="persona-instructions" hint="Left empty, the bot keeps its own instructions.">
          <textarea id="persona-instructions" className="text-input cfg-textarea cfg-textarea--tall" rows={6} maxLength={8000} value={d.instructions} placeholder="e.g. Speak calmly, like a starship navigator. Use one space metaphor at most per reply." onChange={(e) => put('instructions', e.target.value)} />
        </Field>

        <div className="persona-editor__part">Voice</div>
        <div className="persona-editor__voice">
          <label>
            <span>Voice</span>
            <select className="text-input" value={d.voice ?? ''} onChange={(e) => put('voice', e.target.value || null)}>
              <option value="">Keep the bot’s own</option>
              {opts.voices.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
            </select>
          </label>
          <label>
            <span>Speed</span>
            <select className="text-input" value={d.voiceSpeed == null ? '' : String(d.voiceSpeed)} onChange={(e) => put('voiceSpeed', e.target.value ? Number(e.target.value) : null)}>
              <option value="">Keep the bot’s own</option>
              {opts.speeds.map((s) => <option key={s} value={String(s)}>{Number(s.toFixed(2))}x</option>)}
            </select>
          </label>
          <label>
            <span>Language</span>
            <select className="text-input" value={d.voiceLanguage ?? ''} onChange={(e) => put('voiceLanguage', e.target.value || null)}>
              <option value="">Keep the bot’s own</option>
              {opts.languages.map((l) => <option key={l.code} value={l.code}>{l.name}</option>)}
            </select>
          </label>
        </div>

        {error && <div className="cfg-row__sub avatar-maker__error" role="alert">{error}</div>}
        <div className="persona-editor__buttons">
          <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={onCancel}>Cancel</button>
          <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy || !d.name.trim()} onClick={() => void save()}>{busy ? 'Saving…' : id ? 'Save changes' : 'Save persona'}</button>
        </div>
      </div>
    </section>
  );
}
