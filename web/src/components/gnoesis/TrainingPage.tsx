import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Project, ProjectSkill, Skill } from '@shared/types';
import { configApi, type EvalSet, type EvalSetDetail, type SkillVersion } from '../../lib/configApi';
import { relativeShort } from '../../lib/time';
import { useStore } from '../../store';
import { errText } from '../work/shared';
import { ConfirmButton } from '../config/ui';

/**
 * Agent Employee Training: the two halves of teaching a bot.
 *
 * Evals are saved test inputs with an expected answer, run offline through the bot's own instructions and the
 * corrections it has learned, so a change to a bot can be checked before it ships. Skill Studio is version
 * history for the skills a person writes (a bot's own and a project's): every save keeps the text it replaced,
 * and restoring is one click.
 */

const SUB: { id: 'evals' | 'skills'; label: string }[] = [
  { id: 'evals', label: 'Evals' },
  { id: 'skills', label: 'Skill Studio' },
];

const RULE_HINT = 'Leave empty: any non-empty answer passes. Words separated by | : the answer must contain one. judge: <criterion> : a model grades it.';

export function TrainingPage() {
  const bots = useStore((s) => s.bots);
  const roster = useMemo(() => bots.filter((b) => b.kind !== 'team').sort((a, b) => a.name.localeCompare(b.name)), [bots]);
  const [sub, setSub] = useState<'evals' | 'skills'>('evals');
  const [botId, setBotId] = useState<string>('');

  useEffect(() => {
    if (botId && roster.some((b) => b.id === botId)) return;
    setBotId(roster[0]?.id ?? '');
  }, [roster, botId]);

  return (
    <div className="train">
      <p className="gw-lede">
        Two ways to make a bot better. Evals replay saved test inputs through the bot and grade the answers, so an
        instruction change can be checked before it ships. Skill Studio keeps every version of the skills you write,
        so a bad edit is one click from undone.
      </p>
      <div className="perf-bar" role="tablist" aria-label="Training section">
        {SUB.map((s) => (
          <button key={s.id} type="button" role="tab" aria-selected={sub === s.id} className={`perf-period${sub === s.id ? ' is-active' : ''}`} onClick={() => setSub(s.id)}>{s.label}</button>
        ))}
      </div>
      {sub === 'evals' ? <Evals bots={roster} botId={botId} setBotId={setBotId} /> : <SkillStudio bots={roster} botId={botId} setBotId={setBotId} />}
    </div>
  );
}

function BotPicker({ bots, botId, setBotId }: { bots: { id: string; name: string }[]; botId: string; setBotId: (v: string) => void }) {
  if (!bots.length) return <div className="perf-empty">No agents yet. Make one in Bot HQ first.</div>;
  return (
    <label className="train-pick">
      <span className="cfg-section__label">Agent</span>
      <select className="text-input" value={botId} onChange={(e) => setBotId(e.target.value)}>
        {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
      </select>
    </label>
  );
}

// ---------- evals ----------

function Evals({ bots, botId, setBotId }: { bots: { id: string; name: string }[]; botId: string; setBotId: (v: string) => void }) {
  const [sets, setSets] = useState<EvalSet[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<EvalSetDetail | null>(null);
  const [detailErr, setDetailErr] = useState<string | null>(null);

  const load = useCallback(() => {
    if (!botId) { setSets([]); return; }
    configApi.evalSets(botId).then((r) => { setSets(r.sets); setError(null); }).catch((e) => { setSets([]); setError(errText(e, 'Could not load the evals')); });
  }, [botId]);

  useEffect(() => { setOpenId(null); setDetail(null); load(); }, [load]);

  const loadDetail = useCallback((id: string) => {
    configApi.evalSet(id).then((d) => { setDetail(d); setDetailErr(null); }).catch((e) => setDetailErr(errText(e, 'Could not load this set')));
  }, []);

  useEffect(() => {
    if (!openId) return;
    loadDetail(openId);
  }, [openId, loadDetail]);

  const running = detail?.runs[0]?.status === 'running';
  useEffect(() => {
    if (!openId || !running) return;
    const t = setInterval(() => loadDetail(openId), 2500);
    return () => clearInterval(t);
  }, [openId, running, loadDetail]);

  const create = async () => {
    if (!name.trim() || !botId) return;
    setBusy(true);
    try {
      const r = await configApi.createEvalSet({ botId, name: name.trim() });
      setName('');
      load();
      setOpenId(r.set.id);
    } catch (e) { setError(errText(e, 'Could not create the set')); }
    setBusy(false);
  };

  if (error) return <div className="card__error" role="alert">{error}</div>;

  return (
    <div className="train-sec">
      <BotPicker bots={bots} botId={botId} setBotId={setBotId} />
      <div className="train-split">
        <div className="train-list">
          <div className="train-list__head">Eval sets{sets ? ` · ${sets.length}` : ''}</div>
          {sets === null ? <div className="train-list__empty">Loading…</div> : sets.length === 0 ? (
            <div className="train-list__empty">No sets for this agent yet.</div>
          ) : sets.map((s) => (
            <button key={s.id} type="button" className={`train-row${openId === s.id ? ' is-active' : ''}`} onClick={() => setOpenId(s.id)}>
              <span className="train-row__name">{s.name}</span>
              <span className="train-row__meta">
                {s.cases} case{s.cases === 1 ? '' : 's'}
                {s.lastRun && <> · {s.lastRun.status === 'running' ? 'running…' : `${s.lastRun.passed}/${s.lastRun.total} passed`}</>}
              </span>
            </button>
          ))}
          <div className="train-new">
            <input className="text-input" placeholder="New set name" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void create(); }} />
            <button type="button" className="btn btn--secondary btn--sm" disabled={busy || !name.trim()} onClick={() => void create()}>Add set</button>
          </div>
        </div>
        <div className="train-detail">
          {detailErr && <div className="card__error" role="alert">{detailErr}</div>}
          {!openId ? <div className="train-list__empty">Pick a set, or add one.</div> : !detail ? <div className="train-list__empty">Loading…</div> : (
            <EvalDetail detail={detail} onChange={() => loadDetail(detail.id)} onDeleted={() => { setOpenId(null); setDetail(null); load(); }} />
          )}
        </div>
      </div>
    </div>
  );
}

function EvalDetail({ detail, onChange, onDeleted }: { detail: EvalSetDetail; onChange: () => void; onDeleted: () => void }) {
  const [input, setInput] = useState('');
  const [expect, setExpect] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const last = detail.runs[0] ?? null;
  const running = last?.status === 'running';

  const addCase = async () => {
    if (!input.trim()) return;
    setBusy(true);
    try {
      await configApi.addEvalCase(detail.id, { input: input.trim(), expect: expect.trim() });
      setInput(''); setExpect('');
      onChange();
    } catch (e) { setErr(errText(e, 'Could not add the case')); }
    setBusy(false);
  };

  const run = async () => {
    setBusy(true); setErr(null);
    try { await configApi.runEvalSet(detail.id); onChange(); } catch (e) { setErr(errText(e, 'Could not start the run')); }
    setBusy(false);
  };

  return (
    <>
      <div className="train-detail__head">
        <div>
          <div className="train-detail__name">{detail.name}</div>
          <div className="train-detail__meta">
            {detail.note || 'Offline: the bot answers with its instructions and learned corrections; nothing is posted.'}
          </div>
        </div>
        <button type="button" className="btn btn--primary btn--sm" disabled={busy || running || !detail.cases} onClick={() => void run()}>
          {running ? 'Running…' : 'Run evals'}
        </button>
      </div>
      {err && <div className="card__error" role="alert">{err}</div>}

      {last && (
        <div className="train-run">
          <div className="train-run__head">
            <span className={`train-badge train-badge--${last.status}`}>{last.status === 'running' ? 'Running' : last.status === 'error' ? 'Failed' : `${Math.round((last.passed / Math.max(1, last.total)) * 100)}% passed`}</span>
            <span className="train-run__meta">{last.passed}/{last.total} · {relativeShort(last.startedAt)}{last.error ? ` · ${last.error}` : ''}</span>
          </div>
          <ul className="train-results">
            {last.detail.map((r) => (
              <li key={r.caseId} className={`train-result${r.passed ? ' is-pass' : ' is-fail'}`}>
                <div className="train-result__top">
                  <span className="train-result__q">{r.input}</span>
                  <span className="train-result__why">{r.why}</span>
                </div>
                {r.output && <pre className="train-result__out">{r.output}</pre>}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="train-cases">
        <div className="cfg-section__label">Cases · {detail.caseList.length}</div>
        {detail.caseList.length === 0 ? <div className="train-list__empty">No cases yet. Add the questions you want this agent to pass.</div> : (
          <ul className="train-caselist">
            {detail.caseList.map((c) => (
              <li key={c.id} className="train-case">
                <div className="train-case__text">
                  <div className="train-case__q">{c.input}</div>
                  <div className="train-case__e">{c.expect ? `expect: ${c.expect}` : 'expect: any answer'}</div>
                </div>
                <ConfirmButton confirmLabel="Remove" onConfirm={async () => { await configApi.deleteEvalCase(c.id); onChange(); }}>Remove</ConfirmButton>
              </li>
            ))}
          </ul>
        )}
        <div className="train-caseform">
          <textarea className="text-input" rows={2} placeholder="Question or task to give the agent" value={input} onChange={(e) => setInput(e.target.value)} />
          <input className="text-input" placeholder="Expected answer" title={RULE_HINT} value={expect} onChange={(e) => setExpect(e.target.value)} />
          <div className="train-caseform__foot">
            <span className="train-hint">{RULE_HINT}</span>
            <button type="button" className="btn btn--secondary btn--sm" disabled={busy || !input.trim()} onClick={() => void addCase()}>Add case</button>
          </div>
        </div>
      </div>

      <ConfirmButton className="cfg-btn cfg-btn--ghost-danger train-del" confirmLabel="Delete set" onConfirm={async () => { await configApi.deleteEvalSet(detail.id); onDeleted(); }}>Delete set</ConfirmButton>
    </>
  );
}

// ---------- skill studio ----------

type SkillPick = { scope: 'bot' | 'project'; id: string; name: string };

function SkillStudio({ bots, botId, setBotId }: { bots: { id: string; name: string }[]; botId: string; setBotId: (v: string) => void }) {
  const [botSkills, setBotSkills] = useState<Skill[] | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState('');
  const [projectSkills, setProjectSkills] = useState<ProjectSkill[] | null>(null);
  const [pick, setPick] = useState<SkillPick | null>(null);
  const [versions, setVersions] = useState<SkillVersion[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => { configApi.projects().then((r) => setProjects(r.projects)).catch(() => setProjects([])); }, []);

  useEffect(() => {
    setBotSkills(null);
    if (!botId) return;
    configApi.settings(botId).then((r) => setBotSkills(r.skills)).catch((e) => { setBotSkills([]); setErr(errText(e, 'Could not load this agent’s skills')); });
  }, [botId]);

  useEffect(() => {
    setProjectSkills(null);
    if (!projectId) { setProjectSkills([]); return; }
    configApi.project(projectId).then((r) => setProjectSkills(r.skills)).catch((e) => { setProjectSkills([]); setErr(errText(e, 'Could not load this project’s skills')); });
  }, [projectId]);

  const loadVersions = useCallback((p: SkillPick) => {
    setPick(p); setVersions(null); setOpen(null);
    configApi.skillVersions(p.scope, p.id).then((r) => setVersions(r.versions)).catch((e) => { setVersions([]); setErr(errText(e, 'Could not load the versions')); });
  }, []);

  const restore = async (v: SkillVersion) => {
    try {
      await configApi.restoreSkillVersion(v.id);
      if (pick) loadVersions(pick);
    } catch (e) { setErr(errText(e, 'Could not restore that version')); }
  };

  return (
    <div className="train-sec">
      <BotPicker bots={bots} botId={botId} setBotId={setBotId} />
      {err && <div className="card__error" role="alert">{err}</div>}
      <div className="train-split">
        <div className="train-list">
          <div className="train-list__head">Agent skills{botSkills ? ` · ${botSkills.length}` : ''}</div>
          {botSkills === null ? <div className="train-list__empty">Loading…</div> : botSkills.length === 0 ? (
            <div className="train-list__empty">This agent has no skills of its own yet.</div>
          ) : botSkills.map((s) => (
            <button key={s.id} type="button" className={`train-row${pick?.scope === 'bot' && pick.id === s.id ? ' is-active' : ''}`} onClick={() => loadVersions({ scope: 'bot', id: s.id, name: s.name })}>
              <span className="train-row__name">{s.name}</span>
              <span className="train-row__meta">edited {relativeShort(s.updatedAt)}</span>
            </button>
          ))}
          <div className="train-list__head train-list__head--gap">Project skills</div>
          <select className="text-input train-proj" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
            <option value="">Pick a project…</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          {projectSkills === null ? <div className="train-list__empty">Loading…</div> : !projectId ? null : projectSkills.length === 0 ? (
            <div className="train-list__empty">No skills on this project.</div>
          ) : projectSkills.map((s) => (
            <button key={s.id} type="button" className={`train-row${pick?.scope === 'project' && pick.id === s.id ? ' is-active' : ''}`} onClick={() => loadVersions({ scope: 'project', id: s.id, name: s.name })}>
              <span className="train-row__name">{s.name}</span>
              <span className="train-row__meta">edited {relativeShort(s.updatedAt)}</span>
            </button>
          ))}
        </div>
        <div className="train-detail">
          {!pick ? <div className="train-list__empty">Pick a skill to see its versions.</div> : (
            <>
              <div className="train-detail__head">
                <div>
                  <div className="train-detail__name">{pick.name}</div>
                  <div className="train-detail__meta">{pick.scope === 'bot' ? 'This agent’s own skill' : 'A project skill'} · every save keeps the text it replaced</div>
                </div>
              </div>
              {versions === null ? <div className="train-list__empty">Loading…</div> : versions.length === 0 ? (
                <div className="train-list__empty">No versions yet. Edit the skill and save it; the previous text is kept here.</div>
              ) : (
                <ul className="train-versions">
                  {versions.map((v) => (
                    <li key={v.id} className="train-version">
                      <div className="train-version__top">
                        <span className="train-version__when">{relativeShort(v.createdAt)}</span>
                        <span className="train-version__note">{v.note}</span>
                        <button type="button" className="link-btn link-btn--small" onClick={() => setOpen(open === v.id ? null : v.id)}>{open === v.id ? 'Hide' : 'Show'}</button>
                        <button type="button" className="btn btn--secondary btn--sm" onClick={() => void restore(v)}>Restore</button>
                      </div>
                      {open === v.id && <pre className="train-version__body">{v.body}</pre>}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
