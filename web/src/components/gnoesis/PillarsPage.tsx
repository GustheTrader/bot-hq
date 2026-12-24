import type { ReactNode } from 'react';
import { useConfigUI, type AppSection, type WorkTab } from '../../configStore';

type Status = 'live' | 'partial' | 'planned';
type Go = { tab: WorkTab } | { view: 'teams' | 'tasks' | 'hq' } | { settings: AppSection };
interface Item { text: string; status: Status; how: string; go?: Go; goLabel?: string }
interface Pillar { id: string; title: string; motto: string; forWhom: string; icon: 'tasks' | 'org' | 'book' | 'chip'; items: Item[] }

/**
 * The four pillars an organization of agents needs (the framing comes from Paperclip): the tasks, the org,
 * the training and the infrastructure. Each line says plainly whether Bot HQ has it today, has part of it, or
 * not yet, and opens the place where it lives.
 */
export const PILLARS: Pillar[] = [
  {
    id: 'tasks', title: 'Agentic Task Manager', motto: 'Declare intent. Agents work. You verify the output.', forWhom: 'Everyone, daily', icon: 'tasks',
    items: [
      { text: 'Tasks, approvals & review gates', status: 'live', how: 'The project board: bots hand cards to Review and only you approve them to Done. Actions in apps connected through Composio can ask first; Bot HQ’s own tools (Macro, Build-flow, leads) don’t.', go: { view: 'hq' }, goLabel: 'Board in HQ activity' },
      { text: 'Proactive agent coworkers', status: 'live', how: 'Check-ins and event triggers start bots on their own; what needs you is collected in one place.', go: { tab: 'attention' }, goLabel: 'Needs attention' },
      { text: 'Auditable routines & workflows', status: 'live', how: 'Scheduled and event routines per bot; every run is kept in the bot’s chat with its tool calls.', go: { tab: 'all' }, goLabel: 'All work' },
      { text: 'Verify from diffs, screenshots & tests', status: 'live', how: 'Each card carries its own evidence: a diff, screenshot, test result, link or note, attached from the card or by the bot itself. Worktrees, GitHub and artifacts are alongside it.', go: { view: 'hq' }, goLabel: 'Board in HQ activity' },
    ],
  },
  {
    id: 'org', title: 'Org Chart for Agents', motto: 'Roles, permissions & boundaries for humans and agents.', forWhom: 'Managers', icon: 'org',
    items: [
      { text: 'Mixed human + agent org chart', status: 'live', how: 'Drawn automatically from your workspaces, teams, people and bots.', go: { tab: 'org' }, goLabel: 'Org chart' },
      { text: 'Responsibilities, delegation, specialization', status: 'live', how: 'Team leads, members and observers; bots delegate to each other and post to team channels.', go: { view: 'teams' }, goLabel: 'Teams' },
      { text: 'Governance: who can do what', status: 'live', how: 'Every action a Bot can take is set to always allow, ask first, or blocked, including Bot HQ’s own tools. Workspace roles decide who may change anything at all.', go: { settings: 'permissions' }, goLabel: 'Permissions' },
      { text: 'Scoped secrets & company boundaries', status: 'live', how: 'Each workspace has its own app allowlist and its own secrets; a Bot is refused before an app is touched and reads a secret only by name inside its workspace.', go: { settings: 'boundaries' }, goLabel: 'Boundaries' },
    ],
  },
  {
    id: 'training', title: 'Agent Employee Training', motto: 'Design, train & evaluate your AI employees.', forWhom: 'Enablers', icon: 'book',
    items: [
      { text: 'Skill Studio & shared org-wide skills', status: 'live', how: 'Bot skills and project skills, each with version history: every save keeps the text it replaced and restores in one click. The shared library (Zo, Hermes, Anthropic) is read alongside.', go: { tab: 'training' }, goLabel: 'Training' },
      { text: 'Evals & saved test runs', status: 'live', how: 'Saved test inputs per bot, graded off a keyword rule or a model judge, run offline through the bot’s instructions and learned corrections. Every run and answer is kept.', go: { tab: 'training' }, goLabel: 'Training' },
      { text: 'Active learning loops, quality metrics', status: 'live', how: 'First-time approval per bot, your send-back reasons, and a distill step that turns those reasons into correction rules the bot reads. Rules arrive switched off for you to accept.', go: { tab: 'performance' }, goLabel: 'Performance' },
      { text: 'Performance reviews for agents', status: 'live', how: 'A review per bot from its board history: first-time approval, sent back, wait in Review, start to approval, stuck work, and your reasons.', go: { tab: 'performance' }, goLabel: 'Performance' },
    ],
  },
  {
    id: 'os', title: 'Agentic OS', motto: 'The infrastructure that makes the work run.', forWhom: 'IT & platform', icon: 'chip',
    items: [
      { text: 'Cross-provider runtime: any model, any agent', status: 'live', how: 'Hermes, Claude Code, Codex, Pi, OpenCode and more, with models routed through 9Router.', go: { settings: 'models' }, goLabel: 'Models' },
      { text: 'Sandboxing, integrations & MCP servers', status: 'live', how: 'Each bot has its own screen on the computer, connected apps, and its own MCP server.', go: { settings: 'apps' }, goLabel: 'Apps' },
      { text: 'SSO, GRC, RBAC & cost controls', status: 'live', how: 'Sign-in and workspace members with owner, editor or viewer roles, a monthly spend limit per workspace with a per-person cap, and a usage history. Over the limit, routines and other Bots stop; a turn you start never does.', go: { settings: 'access' }, goLabel: 'Access and spending' },
      { text: 'Data privacy, trace collection, compounding data value', status: 'live', how: 'The trace is yours: full, redacted or off, kept as long as you choose, downloadable as JSON, erasable, and fed back into memory when it is on.', go: { settings: 'privacy' }, goLabel: 'Privacy' },
    ],
  },
];

const STATUS_LABEL: Record<Status, string> = { live: 'In Bot HQ', partial: 'Partly', planned: 'Not yet' };

const ICONS: Record<Pillar['icon'], ReactNode> = {
  tasks: <><rect x="4" y="4" width="16" height="16" rx="3" /><path d="M8 10l2 2 4-4M8 16h8" /></>,
  org: <><rect x="9" y="3" width="6" height="5" rx="1" /><rect x="3" y="16" width="6" height="5" rx="1" /><rect x="15" y="16" width="6" height="5" rx="1" /><path d="M12 8v4M6 16v-4h12v4" /></>,
  book: <><path d="M4 5a2 2 0 0 1 2-2h5v17H6a2 2 0 0 0-2 2z" /><path d="M20 5a2 2 0 0 0-2-2h-5v17h5a2 2 0 0 1 2 2z" /></>,
  chip: <><rect x="6" y="6" width="12" height="12" rx="2" /><rect x="9.5" y="9.5" width="5" height="5" /><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3" /></>,
};

function go(g: Go) {
  const ui = useConfigUI.getState();
  if ('tab' in g) ui.setWorkTab(g.tab);
  else if ('view' in g) ui.setView(g.view);
  else ui.openAppSettings(g.settings);
}

export function PillarsPage() {
  const all = PILLARS.flatMap((p) => p.items);
  const count = (s: Status) => all.filter((i) => i.status === s).length;
  return (
    <div className="pil">
      <p className="gw-lede">Four things have to work for an organization of AI agents to produce: the tasks, the org, the training and the infrastructure. Here is where Bot HQ stands on each: {count('live')} of {all.length} in place{count('partial') ? `, ${count('partial')} partly` : ''}{count('planned') ? `, ${count('planned')} not yet` : ''}.</p>
      <div className="pil-grid">
        {PILLARS.map((p) => (
          <section key={p.id} className="pil-card" aria-labelledby={`pil-${p.id}`}>
            <header className="pil-card__head">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden>{ICONS[p.icon]}</svg>
              <span className="pil-card__for">{p.forWhom}</span>
            </header>
            <h2 id={`pil-${p.id}`} className="pil-card__title">{p.title}</h2>
            <p className="pil-card__motto">{p.motto}</p>
            <ul className="pil-items">
              {p.items.map((i) => (
                <li key={i.text} className="pil-item">
                  <div className="pil-item__top">
                    <span className="pil-item__text">{i.text}</span>
                    <span className={`pil-status pil-status--${i.status}`}>{STATUS_LABEL[i.status]}</span>
                  </div>
                  <div className="pil-item__how">
                    {i.how}
                    {i.go && <> <button type="button" className="link-btn link-btn--small" onClick={() => go(i.go!)}>{i.goLabel} →</button></>}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
