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
      { text: 'Verify from diffs, screenshots & tests', status: 'partial', how: 'Worktrees, GitHub and artifacts, plus each bot’s live screen. Not yet attached to the card itself.', go: { tab: 'worktrees' }, goLabel: 'Worktrees' },
    ],
  },
  {
    id: 'org', title: 'Org Chart for Agents', motto: 'Roles, permissions & boundaries for humans and agents.', forWhom: 'Managers', icon: 'org',
    items: [
      { text: 'Mixed human + agent org chart', status: 'live', how: 'Drawn automatically from your workspaces, teams, people and bots.', go: { tab: 'org' }, goLabel: 'Org chart' },
      { text: 'Responsibilities, delegation, specialization', status: 'live', how: 'Team leads, members and observers; bots delegate to each other and post to team channels.', go: { view: 'teams' }, goLabel: 'Teams' },
      { text: 'Governance: who can do what', status: 'partial', how: 'Per-action approvals for apps connected through Composio: always allow, ask first, or blocked. Bot HQ’s own tools (Macro, Build-flow, leads) run without asking.', go: { settings: 'permissions' }, goLabel: 'Permissions' },
      { text: 'Scoped secrets & company boundaries', status: 'partial', how: 'Workspaces keep bots, teams and projects apart. App connections are still per account, not per workspace.' },
    ],
  },
  {
    id: 'training', title: 'Agent Employee Training', motto: 'Design, train & evaluate your AI employees.', forWhom: 'Enablers', icon: 'book',
    items: [
      { text: 'Skill Studio & shared org-wide skills', status: 'partial', how: 'Bot skills, project skills, and the shared library (Zo, Hermes, Anthropic) every bot can read. No version history yet.', go: { tab: 'projects' }, goLabel: 'Projects' },
      { text: 'Evals & saved test runs', status: 'planned', how: 'An offline eval set exists for the data plane; saved test inputs per bot are not in the app yet.' },
      { text: 'Active learning loops, quality metrics', status: 'partial', how: 'First-time approval per bot, and your send-back reasons reach the bot (on its cards and in my_review). Bots also keep learned memories. Instructions are not updated automatically.', go: { tab: 'performance' }, goLabel: 'Performance' },
      { text: 'Performance reviews for agents', status: 'live', how: 'A review per bot from its board history: first-time approval, sent back, wait in Review, start to approval, stuck work, and your reasons.', go: { tab: 'performance' }, goLabel: 'Performance' },
    ],
  },
  {
    id: 'os', title: 'Agentic OS', motto: 'The infrastructure that makes the work run.', forWhom: 'IT & platform', icon: 'chip',
    items: [
      { text: 'Cross-provider runtime: any model, any agent', status: 'live', how: 'Hermes, Claude Code, Codex, Pi, OpenCode and more, with models routed through 9Router.', go: { settings: 'models' }, goLabel: 'Models' },
      { text: 'Sandboxing, integrations & MCP servers', status: 'live', how: 'Each bot has its own screen on the computer, connected apps, and its own MCP server.', go: { settings: 'apps' }, goLabel: 'Apps' },
      { text: 'SSO, GRC, RBAC & cost controls', status: 'partial', how: 'Sign-in and workspace members. No roles beyond owner and member, and no spend limits yet.' },
      { text: 'Data privacy, trace collection, compounding data value', status: 'partial', how: 'Every turn and tool call is kept on your own server and feeds memory. No opt-in tracing controls yet.' },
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
      <p className="gw-lede">Four things have to work for an organization of AI agents to produce: the tasks, the org, the training and the infrastructure. Here is where Bot HQ stands on each: {count('live')} in place, {count('partial')} partly, {count('planned')} not yet.</p>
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
