import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Bot, LibrarySkill } from '@shared/types';
import { configApi } from '../../lib/configApi';
import { useStore } from '../../store';
import { Switch } from './ui';

/**
 * Settings → Skills: the skill library on the bots' computer (Zo, Hermes, Anthropic), and which of those skills are
 * on for each agent. Pick an agent in the drop-down, then turn skills on. An agent sees what each skill it has on is
 * for and loads the full text when the work calls for it, whichever program runs it (Hermes, Codex, Claude Code, Pi).
 */

const SOURCE_LABEL: Record<LibrarySkill['source'], string> = { zo: 'Zo', hermes: 'Hermes', anthropic: 'Anthropic' };
const HARNESS_LABEL: Record<string, string> = { hermes: 'Hermes', codex: 'Codex', 'claude-code': 'Claude Code', pi: 'Pi', opencode: 'OpenCode', deepseek: 'DeepSeek' };
type SourceFilter = 'all' | LibrarySkill['source'];

const errText = (e: unknown, fallback: string) => (e as Error)?.message || fallback;

export function SkillsSection({ initialBotId }: { initialBotId?: string | null }) {
  const allBots = useStore((s) => s.bots);
  const selectedBotId = useStore((s) => s.selectedBotId);
  const agents = useMemo(() => allBots.filter((b: Bot) => b.kind !== 'team'), [allBots]);
  const [botId, setBotId] = useState<string | null>(null);
  useEffect(() => {
    if (botId && agents.some((b) => b.id === botId)) return;
    const pick = [initialBotId, selectedBotId].find((id) => id && agents.some((b) => b.id === id)) ?? agents.find((b) => b.isPrimary)?.id ?? agents[0]?.id ?? null;
    setBotId(pick);
  }, [agents, botId, initialBotId, selectedBotId]);
  const bot = agents.find((b) => b.id === botId) ?? null;

  const [library, setLibrary] = useState<LibrarySkill[] | null>(null);
  const [libError, setLibError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    configApi.skillLibrary().then((r) => alive && setLibrary(r.skills)).catch((e) => alive && setLibError(errText(e, 'Could not load the skill library')));
    return () => { alive = false; };
  }, []);

  const [active, setActive] = useState<string[] | null>(null);
  const [max, setMax] = useState(24);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const loadActive = useCallback((id: string) => {
    setActive(null);
    setError(null);
    configApi.botLibrarySkills(id).then((r) => { setActive(r.active); setMax(r.max); }).catch((e) => setError(errText(e, 'Could not read this agent’s skills')));
  }, []);
  useEffect(() => { if (botId) loadActive(botId); }, [botId, loadActive]);

  const toggle = async (skillId: string, on: boolean) => {
    if (!botId) return;
    setBusy(skillId);
    setError(null);
    try {
      const r = await configApi.setBotLibrarySkill(botId, skillId, on);
      setActive(r.active);
    } catch (e) {
      setError(errText(e, 'Could not change that skill'));
    } finally {
      setBusy(null);
    }
  };

  const [query, setQuery] = useState('');
  const [source, setSource] = useState<SourceFilter>('all');
  const shown = useMemo(() => {
    if (!library) return [];
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return library.filter((s) => (source === 'all' || s.source === source)
      && words.every((w) => `${s.name} ${s.description} ${s.category} ${s.id}`.toLowerCase().includes(w)));
  }, [library, query, source]);

  const on = new Set(active ?? []);
  const onSkills = (active ?? []).map((id) => library?.find((s) => s.id === id) ?? ({ id, source: 'zo', name: id, description: '', category: '', missing: true } as LibrarySkill & { missing?: boolean }));
  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const s of library ?? []) c[s.source] = (c[s.source] ?? 0) + 1;
    return c;
  }, [library]);

  return (
    <>
      <div className="app-settings__head">
        <h1>Skills</h1>
        <p>Ready-made instructions on the bots’ computer. Pick an agent and turn skills on: it sees what each one is for and loads it when the work calls for it.</p>
      </div>

      <section className="cfg-section">
        <div className="cfg-section__label">Agent</div>
        <div className="cfg-card">
          <div className="cfg-row skills-agent">
            {agents.length === 0 ? (
              <div className="cfg-empty cfg-empty--flat">No agents yet.</div>
            ) : (
              <>
                <select className="text-input skills-agent__pick" value={botId ?? ''} onChange={(e) => setBotId(e.target.value)} aria-label="Agent">
                  {agents.map((b) => <option key={b.id} value={b.id}>{b.name} · {HARNESS_LABEL[b.harness] ?? b.harness ?? 'Hermes'}</option>)}
                </select>
                <div className="cfg-row__sub skills-agent__count">{active ? `${active.length} of ${max} on` : 'Loading…'}</div>
              </>
            )}
          </div>
        </div>
      </section>

      {error && <section className="cfg-section"><div className="cfg-card"><div className="cfg-empty cfg-empty--flat" role="alert">{error}</div></div></section>}

      {bot && active && active.length > 0 && (
        <section className="cfg-section">
          <div className="cfg-section__label">On for {bot.name}</div>
          <div className="cfg-card">
            {onSkills.map((s) => (
              <SkillRow key={s.id} skill={s} missing={(s as { missing?: boolean }).missing} on busy={busy === s.id} onToggle={(v) => toggle(s.id, v)} />
            ))}
          </div>
        </section>
      )}

      <section className="cfg-section">
        <div className="cfg-section__label">Library{library ? ` · ${library.length}` : ''}</div>
        <div className="skills-filter">
          <input className="text-input" type="search" placeholder="Search skills" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search skills" />
          <select className="text-input" value={source} onChange={(e) => setSource(e.target.value as SourceFilter)} aria-label="Source">
            <option value="all">All sources</option>
            {(Object.keys(SOURCE_LABEL) as LibrarySkill['source'][]).map((k) => <option key={k} value={k}>{SOURCE_LABEL[k]}{counts[k] ? ` (${counts[k]})` : ''}</option>)}
          </select>
        </div>
        <div className="cfg-card">
          {libError ? (
            <div className="cfg-empty cfg-empty--flat">{libError}</div>
          ) : !library ? (
            <div className="cfg-empty cfg-empty--flat">Loading…</div>
          ) : shown.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">{library.length ? 'No skill matches.' : 'No skills on the computer yet.'}</div>
          ) : (
            shown.map((s) => (
              <SkillRow key={s.id} skill={s} on={on.has(s.id)} busy={busy === s.id} disabled={!bot || !active || (!on.has(s.id) && active.length >= max)} onToggle={(v) => toggle(s.id, v)} />
            ))
          )}
        </div>
      </section>
    </>
  );
}

function SkillRow({ skill, on, busy, disabled, missing, onToggle }: { skill: LibrarySkill; on: boolean; busy?: boolean; disabled?: boolean; missing?: boolean; onToggle: (v: boolean) => void }) {
  return (
    <div className="cfg-row">
      <div className="cfg-row__text">
        <div className="cfg-row__title">{skill.name}</div>
        <div className="cfg-row__sub skills-desc" title={skill.description || undefined}>
          {missing ? 'No longer on the computer. Turn it off to remove it.' : skill.description || 'No description.'}
        </div>
        {!missing && <div className="skills-meta">{SOURCE_LABEL[skill.source]}{skill.category ? ` · ${skill.category}` : ''}</div>}
      </div>
      <Switch on={on} onChange={onToggle} disabled={busy || disabled} label={`${on ? 'Turn off' : 'Turn on'} ${skill.name}`} />
    </div>
  );
}
