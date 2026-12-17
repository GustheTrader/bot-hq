import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Bot, LibrarySkill } from '@shared/types';
import { configApi } from '../../lib/configApi';
import { categoryOf, groupSkills, skillCategory, type SkillCategoryKey } from '../../lib/skillCategories';
import { sourceLabel, sourceOptions } from '../../lib/skillSources';
import { useStore } from '../../store';
import { Switch } from './ui';

/**
 * Settings → Skills: the skill library on the bots' computer (Zo, Hermes, Anthropic and any synced skill packs), and which of those skills are
 * on for each agent. Pick an agent in the drop-down, then turn skills on. An agent sees what each skill it has on is
 * for and loads the full text when the work calls for it, whichever program runs it (Hermes, Codex, Claude Code, Pi).
 */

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
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  // The agent on screen now: a reply for an agent the user has moved away from must not redraw this one's switches.
  const shownBot = useRef<string | null>(null);
  shownBot.current = botId;
  const loadActive = useCallback((id: string) => {
    setActive(null);
    setError(null);
    setLoadError(null);
    setBusy(new Set());
    configApi.botLibrarySkills(id)
      .then((r) => { if (shownBot.current === id) { setActive(r.active); setMax(r.max); } })
      .catch((e) => { if (shownBot.current === id) setLoadError(errText(e, 'Could not read this agent’s skills')); });
  }, []);
  useEffect(() => { if (botId) loadActive(botId); }, [botId, loadActive]);

  const toggle = async (skillId: string, on: boolean) => {
    const id = botId;
    if (!id) return;
    setBusy((b) => new Set(b).add(skillId));
    setError(null);
    try {
      const r = await configApi.setBotLibrarySkill(id, skillId, on);
      if (shownBot.current === id) setActive(r.active);
    } catch (e) {
      if (shownBot.current === id) setError(errText(e, 'Could not change that skill'));
    } finally {
      if (shownBot.current === id) setBusy((b) => { const n = new Set(b); n.delete(skillId); return n; });
    }
  };

  const [query, setQuery] = useState('');
  const [source, setSource] = useState<SourceFilter>('all');
  const [cat, setCat] = useState<'all' | SkillCategoryKey>('all');
  // Search and source narrow the library; the groups (and their counts on the chips) are made from what is left,
  // sorted by name so the same skill from two sources sits side by side.
  const groups = useMemo(() => {
    if (!library) return [];
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const shown = library.filter((s) => (source === 'all' || s.source === source)
      && words.every((w) => `${s.name} ${s.description} ${s.category} ${s.id} ${skillCategory(categoryOf(s)).title}`.toLowerCase().includes(w)));
    shown.sort((a, b) => a.name.localeCompare(b.name) || sourceLabel(a).localeCompare(sourceLabel(b)));
    return groupSkills(shown);
  }, [library, query, source]);
  // A picked category the search or source leaves empty would hide every match (and its own chip), so all groups show
  // until the search lets it match again.
  const pickedCat = cat !== 'all' && groups.some((g) => g.category.key === cat) ? cat : 'all';
  const shownGroups = pickedCat === 'all' ? groups : groups.filter((g) => g.category.key === pickedCat);
  const shownCount = groups.reduce((n, g) => n + g.skills.length, 0);

  const on = new Set(active ?? []);
  // Until the library loads, a skill is only its id: no source or description is claimed for it.
  const onSkills = (active ?? []).map((id) => library?.find((s) => s.id === id) ?? ({ id, source: 'zo', name: id, description: '', category: '', missing: !!library, unknown: !library } as LibrarySkill & { missing?: boolean; unknown?: boolean }));
  const sources = useMemo(() => sourceOptions(library), [library]);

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
                <div className="cfg-row__sub skills-agent__count">{active ? `${active.length} of ${max} on` : loadError ? 'Not loaded' : 'Loading…'}</div>
              </>
            )}
          </div>
        </div>
      </section>

      {loadError && (
        <section className="cfg-section">
          <div className="cfg-card">
            <div className="cfg-row" role="alert">
              <div className="cfg-row__text"><div className="cfg-row__sub">{loadError}</div></div>
              <button type="button" className="cfg-btn" onClick={() => botId && loadActive(botId)}>Try again</button>
            </div>
          </div>
        </section>
      )}
      {error && <section className="cfg-section"><div className="cfg-card"><div className="cfg-empty cfg-empty--flat" role="alert">{error}</div></div></section>}

      {bot && active && active.length > 0 && (
        <section className="cfg-section">
          <div className="cfg-section__label">On for {bot.name}</div>
          <div className="cfg-card">
            {onSkills.map((s) => (
              <SkillRow key={s.id} skill={s} missing={(s as { missing?: boolean }).missing} unknown={(s as { unknown?: boolean }).unknown} on showCategory busy={busy.has(s.id)} onToggle={(v) => toggle(s.id, v)} />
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
            {sources.map((o) => <option key={o.key} value={o.key}>{o.label}{o.count ? ` (${o.count})` : ''}</option>)}
          </select>
        </div>
        {groups.length > 0 && (
          <div className="skills-cats" role="group" aria-label="Category">
            <button type="button" className={`skills-cat${pickedCat === 'all' ? ' is-on' : ''}`} aria-pressed={pickedCat === 'all'} onClick={() => setCat('all')}>
              All <span className="skills-cat__n">{shownCount}</span>
            </button>
            {groups.map((g) => (
              <button key={g.category.key} type="button" className={`skills-cat${pickedCat === g.category.key ? ' is-on' : ''}`} aria-pressed={pickedCat === g.category.key}
                title={g.category.subtitle} onClick={() => setCat(pickedCat === g.category.key ? 'all' : g.category.key)}>
                {g.category.title} <span className="skills-cat__n">{g.skills.length}</span>
              </button>
            ))}
          </div>
        )}
        {libError ? (
          <div className="cfg-card"><div className="cfg-empty cfg-empty--flat">{libError}</div></div>
        ) : !library ? (
          <div className="cfg-card"><div className="cfg-empty cfg-empty--flat">Loading…</div></div>
        ) : shownGroups.length === 0 ? (
          <div className="cfg-card">
            <div className="cfg-empty cfg-empty--flat">{library.length ? 'No skill matches.' : 'No skills on the computer yet.'}</div>
          </div>
        ) : (
          shownGroups.map((g) => (
            <div key={g.category.key} className="skills-group">
              <div className="skills-group__head">
                <h3 className="skills-group__title">{g.category.title}</h3>
                <span className="skills-group__count">{g.skills.length}</span>
              </div>
              <p className="skills-group__sub">{g.category.subtitle}</p>
              <div className="cfg-card">
                {g.skills.map((s) => (
                  <SkillRow key={s.id} skill={s} on={on.has(s.id)} busy={busy.has(s.id)} disabled={!bot || !active || (!on.has(s.id) && active.length >= max)} onToggle={(v) => toggle(s.id, v)} />
                ))}
              </div>
            </div>
          ))
        )}
      </section>
    </>
  );
}

/** `showCategory`: in a list that is not grouped by category, say the skill's category after its source. */
function SkillRow({ skill, on, busy, disabled, missing, unknown, showCategory, onToggle }: { skill: LibrarySkill; on: boolean; busy?: boolean; disabled?: boolean; missing?: boolean; unknown?: boolean; showCategory?: boolean; onToggle: (v: boolean) => void }) {
  return (
    <div className="cfg-row">
      <div className="cfg-row__text">
        <div className="cfg-row__title">{skill.name}</div>
        <div className="cfg-row__sub skills-desc" title={skill.description || undefined}>
          {missing ? 'No longer on the computer. Turn it off to remove it.' : unknown ? 'Details show once the library loads.' : skill.description || 'No description.'}
        </div>
        {!missing && !unknown && <div className="skills-meta">{sourceLabel(skill)}{showCategory ? ` · ${skillCategory(categoryOf(skill)).title}` : ''}</div>}
      </div>
      <Switch on={on} onChange={onToggle} disabled={busy || disabled} label={`${on ? 'Turn off' : 'Turn on'} ${skill.name}`} />
    </div>
  );
}
