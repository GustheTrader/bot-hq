import { useCallback, useEffect, useMemo, useState, type DragEvent } from 'react';
import type { BoardCard, BoardEvidence, BoardStage, Bot, Project } from '@shared/types';
import { configApi } from '../../lib/configApi';
import { relativeShort } from '../../lib/time';
import { useStore } from '../../store';
import { useVersion } from '../../configStore';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { errText } from '../work/shared';
import { openBotChat } from './openBot';

/** The columns, left to right. Review is the gate: only a person moves a card on to Done. */
export const COLUMNS: { id: BoardStage; label: string; hint: string }[] = [
  { id: 'backlog', label: 'Backlog', hint: 'Ideas and planned work' },
  { id: 'todo', label: 'To do', hint: 'Ready to start' },
  { id: 'doing', label: 'In progress', hint: 'A bot is on it' },
  { id: 'review', label: 'Review', hint: 'Check the output, then approve' },
  { id: 'done', label: 'Done', hint: 'Approved' },
];

type Filter = 'all' | 'none' | string;

function CardEditor({ card, bots, projects, onClose, onSaved, onChanged }: { card: BoardCard; bots: Bot[]; projects: Project[]; onClose: () => void; onSaved: () => void; onChanged: () => void }) {
  // The card as it was when the editor opened. Save sends only the fields changed here, so a bot moving the card
  // or rewriting its note meanwhile isn't undone by a title edit.
  const [start] = useState(() => ({ title: card.title, note: card.note, botId: card.botId ?? '', projectId: card.projectId ?? '', stage: card.stage }));
  const [form, setForm] = useState(start);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try { await fn(); onSaved(); onClose(); } catch (e) { setError(errText(e, 'Could not save')); setBusy(false); }
  };
  return (
    <div className="kb-edit" onClick={(e) => e.stopPropagation()}>
      <input className="text-input" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} aria-label="Card title" />
      <textarea className="text-input" rows={4} value={form.note} placeholder="Details, acceptance checks, links" onChange={(e) => setForm({ ...form, note: e.target.value })} aria-label="Card details" />
      <div className="kb-edit__row">
        <select className="text-input" value={form.botId} onChange={(e) => setForm({ ...form, botId: e.target.value })} aria-label="Assigned bot">
          <option value="">Unassigned</option>
          {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>
        <select className="text-input" value={form.projectId} onChange={(e) => setForm({ ...form, projectId: e.target.value })} aria-label="Project">
          <option value="">No project</option>
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <select className="text-input" value={form.stage} onChange={(e) => setForm({ ...form, stage: e.target.value as BoardStage })} aria-label="Column">
          {COLUMNS.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
        </select>
      </div>
      <EvidenceList cardId={card.id} onChanged={onChanged} />
      <div className="kb-edit__foot">
        <button type="button" className="btn btn--secondary btn--sm proj-danger" disabled={busy} onClick={() => run(() => configApi.deleteCard(card.id))}>Delete</button>
        <span className="proj-spacer" />
        <button type="button" className="btn btn--secondary btn--sm" disabled={busy} onClick={onClose}>Cancel</button>
        <button type="button" className="btn btn--primary btn--sm" disabled={busy || !form.title.trim()} onClick={() => run(async () => {
          const patch: Parameters<typeof configApi.updateCard>[1] = {};
          if (form.title !== start.title) patch.title = form.title;
          if (form.note !== start.note) patch.note = form.note;
          if (form.botId !== start.botId) patch.botId = form.botId || null;
          if (form.projectId !== start.projectId) patch.projectId = form.projectId || null;
          if (form.stage !== start.stage) patch.stage = form.stage;
          if (Object.keys(patch).length) await configApi.updateCard(card.id, patch);
        })}>{busy ? 'Saving…' : 'Save'}</button>
      </div>
      {error && <div className="card__error" role="alert">{error}</div>}
    </div>
  );
}

/** The five kinds of proof a card can carry (server/src/board.ts EVIDENCE_KINDS). */
const EVIDENCE_KINDS = ['note', 'link', 'diff', 'test', 'screenshot'] as const;

/**
 * How to check the work, attached to the card: a note, a link, a diff, test output or a screenshot. Bots add these
 * when they hand a card to Review; a person can add or remove them here.
 */
function EvidenceList({ cardId, onChanged }: { cardId: string; onChanged: () => void }) {
  const [items, setItems] = useState<BoardEvidence[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<string>('note');
  const [label, setLabel] = useState('');
  const [body, setBody] = useState('');
  const [url, setUrl] = useState('');
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    configApi.evidence(cardId).then((r) => setItems(r.evidence)).catch((e) => { setError(errText(e, 'Could not load evidence')); setItems([]); });
  }, [cardId]);
  useEffect(() => { load(); }, [load]);
  const add = () => {
    setError(null);
    configApi.addEvidence(cardId, { kind, label, body, url })
      .then(() => { setAdding(false); setLabel(''); setBody(''); setUrl(''); load(); onChanged(); })
      .catch((e) => setError(errText(e, 'Could not attach it')));
  };
  const remove = (id: string) => {
    configApi.deleteEvidence(id).then(() => { load(); onChanged(); }).catch((e) => setError(errText(e, 'Could not remove it')));
  };
  return (
    <div className="kb-evidence">
      <div className="kb-evidence__head">
        <span>Evidence{items?.length ? ` · ${items.length}` : ''}</span>
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => setAdding((v) => !v)}>{adding ? 'Close' : 'Attach'}</button>
      </div>
      {items === null ? <div className="kb-evidence__empty">Loading…</div> : items.length === 0 ? (
        <div className="kb-evidence__empty">Nothing attached. A bot adds proof when it moves the card to Review.</div>
      ) : items.map((e) => (
        <div key={e.id} className="kb-evidence__item">
          <div className="kb-evidence__text">
            <div className="kb-evidence__title">{e.label || e.kind} <span className="kb-evidence__kind">{e.kind}</span></div>
            {e.url && <a className="kb-evidence__link" href={e.url} target="_blank" rel="noreferrer noopener">{e.url.length > 80 ? `${e.url.slice(0, 77)}…` : e.url}</a>}
            {e.body && <pre className="kb-evidence__body">{e.body.length > 600 ? `${e.body.slice(0, 600)}…` : e.body}</pre>}
          </div>
          <button type="button" className="btn btn--ghost btn--sm proj-danger" aria-label={`Remove ${e.label || e.kind}`} onClick={() => remove(e.id)}>Remove</button>
        </div>
      ))}
      {adding && (
        <div className="kb-evidence__form">
          <div className="kb-edit__row">
            <select className="text-input" value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Evidence kind">
              {EVIDENCE_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
            </select>
            <input className="text-input" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="What it shows" aria-label="Evidence label" />
          </div>
          <input className="text-input" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Link or file path (optional)" aria-label="Evidence link" />
          <textarea className="text-input" rows={3} value={body} onChange={(e) => setBody(e.target.value)} placeholder="Test output, a diff, or a note" aria-label="Evidence body" />
          <button type="button" className="btn btn--primary btn--sm" onClick={add} disabled={!label.trim() && !body.trim() && !url.trim()}>Attach</button>
        </div>
      )}
      {error && <div className="card__error" role="alert">{error}</div>}
    </div>
  );
}

/**
 * The project board: a kanban that people and bots share. Declare the work as a card, assign a bot and Start it;
 * the bot moves it to Review with a note on how to check it, and you approve it to Done or send it back.
 */
export function ProjectBoard() {
  const allBots = useStore((s) => s.bots);
  const bots = useMemo(() => allBots.filter((b) => b.kind !== 'team'), [allBots]);
  const version = useVersion('board');
  // A deleted bot leaves its cards unassigned on the server: reload when the roster changes too.
  const rosterVersion = useVersion('roster');
  const botsKey = bots.map((b) => b.id).join('|');
  const [projects, setProjects] = useState<Project[]>([]);
  const [cards, setCards] = useState<BoardCard[] | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  // The Review card being sent back, and why (the reason goes into the bot's review and its board_list).
  const [sendingBack, setSendingBack] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<BoardStage | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await configApi.board(filter === 'all' ? undefined : filter);
      setCards(r.cards);
      setError(null);
    } catch (e) { setError(errText(e, 'Could not load the board')); }
  }, [filter]);
  useEffect(() => { void load(); }, [load, version, rosterVersion, botsKey]);
  useEffect(() => { configApi.projects().then((r) => setProjects(r.projects)).catch(() => {}); }, []);

  const projectName = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);
  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);

  /** Runs a change, reloads, and says whether it worked. The error is set after the reload, which would clear it. */
  const act = async (fn: () => Promise<unknown>): Promise<boolean> => {
    setError(null);
    let failed: string | null = null;
    try { await fn(); } catch (e) { failed = errText(e, 'That did not work'); }
    await load();
    if (failed) setError(failed);
    return !failed;
  };

  const add = () => {
    const title = draft.trim();
    if (!title) return;
    setDraft('');
    void act(() => configApi.addCard({ title, projectId: filter !== 'all' && filter !== 'none' ? filter : null }));
  };

  /** Drop on a column: to its end. Drop on a card: just above it. */
  const drop = (stage: BoardStage, before?: BoardCard) => (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setOver(null);
    const id = dragging ?? e.dataTransfer.getData('text/plain');
    setDragging(null);
    const card = cards?.find((c) => c.id === id);
    if (!card || card.id === before?.id) return;
    let position: number | undefined;
    if (before) {
      const col = (cards ?? []).filter((c) => c.stage === stage && c.id !== card.id);
      const i = col.findIndex((c) => c.id === before.id);
      const prev = i > 0 ? col[i - 1].position : before.position - 1;
      position = (prev + before.position) / 2;
    } else if (card.stage === stage) {
      // Dropped on its own column's empty space: to the bottom, unless it is already there.
      const col = (cards ?? []).filter((c) => c.stage === stage);
      if (col[col.length - 1]?.id === card.id) return;
      position = Math.max(...col.map((c) => c.position)) + 1;
    }
    // Show the move straight away; the reload puts it exactly where the server did.
    setCards((cs) => cs && cs.map((c) => (c.id === card.id ? { ...c, stage, position: position ?? Number.MAX_SAFE_INTEGER } : c)).sort((a, b) => a.position - b.position));
    void act(() => configApi.updateCard(card.id, position === undefined ? { stage } : { stage, position }));
  };

  const openChat = openBotChat;

  return (
    <div className="kb">
      <p className="gw-lede">Declare the work as a card, assign a bot and start it. The bot moves it to Review with a note on how to check it; you approve it to Done or send it back.</p>
      <div className="kb-bar">
        <select className="text-input kb-bar__filter" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Show cards for">
          <option value="all">All projects</option>
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          <option value="none">No project</option>
        </select>
        <form className="kb-bar__add" onSubmit={(e) => { e.preventDefault(); add(); }}>
          <input className="text-input" value={draft} placeholder="Add a card to the backlog…" onChange={(e) => setDraft(e.target.value)} aria-label="New card title" />
          <button type="submit" className="btn btn--primary btn--sm" disabled={!draft.trim()}>Add</button>
        </form>
      </div>
      {error && <div className="card__error" role="alert">{error}</div>}
      {cards === null ? <div className="gw-lede">Loading…</div> : (
        <div className="kb-cols">
          {COLUMNS.map((col) => {
            const list = cards.filter((c) => c.stage === col.id);
            return (
              <section key={col.id} className={`kb-col kb-col--${col.id}${over === col.id ? ' is-over' : ''}`} aria-label={col.label}
                onDragOver={(e) => { e.preventDefault(); setOver(col.id); }} onDragLeave={() => setOver((o) => (o === col.id ? null : o))} onDrop={drop(col.id)}>
                <header className="kb-col__head" title={col.hint}>
                  <span className={`kb-col__dot kb-col__dot--${col.id}`} />
                  {col.label}
                  <span className="kb-col__count">{list.length}</span>
                </header>
                <div className="kb-col__cards">
                  {list.length === 0 && <div className="kb-col__empty">{col.hint}</div>}
                  {list.map((c) => {
                    const bot = c.botId ? botById.get(c.botId) : undefined;
                    const byBot = c.createdBy.startsWith('bot:') ? botById.get(c.createdBy.slice(4)) : undefined;
                    return (
                      <article key={c.id} className={`kb-card${dragging === c.id ? ' is-dragging' : ''}${editing === c.id ? ' is-editing' : ''}`} draggable={editing !== c.id && sendingBack !== c.id}
                        onDragStart={(e) => { setDragging(c.id); e.dataTransfer.setData('text/plain', c.id); e.dataTransfer.effectAllowed = 'move'; }}
                        onDragEnd={() => { setDragging(null); setOver(null); }} onDragOver={(e) => e.preventDefault()} onDrop={drop(col.id, c)}
                        onClick={() => setEditing(editing === c.id ? null : c.id)}>
                        {editing === c.id ? (
                          <CardEditor card={c} bots={bots} projects={projects} onClose={() => setEditing(null)} onSaved={load} onChanged={load} />
                        ) : (
                          <>
                            <div className="kb-card__title">{c.title}</div>
                            {c.note && <div className="kb-card__note">{c.note}</div>}
                            <div className="kb-card__meta">
                              {filter === 'all' && c.projectId && <span className="kb-tag">{projectName.get(c.projectId) ?? 'Project'}</span>}
                              {byBot && <span className="kb-tag kb-tag--bot" title={`Added by ${byBot.name}`}>by {byBot.name}</span>}
                              <span className="kb-card__when">{relativeShort(c.updatedAt)}</span>
                            </div>
                            <div className="kb-card__foot">
                              {bot ? (
                                <button type="button" className="kb-who" onClick={(e) => { e.stopPropagation(); openChat(bot.id); }} title={`Open ${bot.name}'s chat`}>
                                  <BotAvatarFor bot={bot} size={18} /> {bot.name}
                                </button>
                              ) : <span className="kb-who kb-who--none">Unassigned</span>}
                              <span className="kb-card__actions">
                              {bot && (c.stage === 'backlog' || c.stage === 'todo') && (
                                <button type="button" className="btn btn--primary btn--sm" onClick={(e) => { e.stopPropagation(); void act(() => configApi.startCard(c.id)); }} title={`Send this card to ${bot.name} and move it to In progress`}>Start</button>
                              )}
                              {c.stage === 'review' && sendingBack !== c.id && (
                                <>
                                  <button type="button" className="btn btn--secondary btn--sm" onClick={(e) => { e.stopPropagation(); setSendingBack(c.id); setReason(''); }} title="Not right yet: say why and send it back to To do">Send back</button>
                                  <button type="button" className="btn btn--primary btn--sm" onClick={(e) => { e.stopPropagation(); void act(() => configApi.updateCard(c.id, { stage: 'done' })); }}>Approve</button>
                                </>
                              )}
                              </span>
                            </div>
                            {sendingBack === c.id && (
                              <form className="kb-back" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); void act(() => configApi.updateCard(c.id, { stage: 'todo', reason })).then((ok) => { if (ok) setSendingBack(null); }); }}>
                                <input className="text-input" autoFocus value={reason} placeholder="What needs to change? (optional; the bot sees it)" onChange={(e) => setReason(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') setSendingBack(null); }} aria-label="Why it is sent back" />
                                <div className="kb-back__row">
                                  <button type="button" className="btn btn--secondary btn--sm" onClick={() => setSendingBack(null)}>Cancel</button>
                                  <button type="submit" className="btn btn--primary btn--sm">Send back</button>
                                </div>
                              </form>
                            )}
                          </>
                        )}
                      </article>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
