import { Activity, Braces, Briefcase, CodeXml, HardHat, House, LayoutDashboard, PanelsTopLeft, SquareTerminal, Users } from 'lucide-react';
import { memo, useCallback, useState } from 'react';
import { useConfigUI, type CodeAppId } from '../configStore';
import { CODE_TABS } from './CodeView';
import { TasksIsland } from './config/TasksView';
import type { Bot } from '@shared/types';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { displayName, inSpace, shownSpace, useStore } from '../store';
import { SpaceSwitcher, SpaceTag } from './Spaces';
import { api } from '../lib/api';
import { Icon } from './Icon';
import { Menu } from './Menu';
import { LiveSignal } from './LiveSignal';
import { popOut } from '../lib/popout';
import { PopOutIcon } from './PopOutIcon';
import { useActiveBotCount } from './HqView';

function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase() || '?';
}


/** The Code tools' sidebar icons; their names and order come from CODE_TABS. */
const CODE_ICONS: Record<CodeAppId, typeof Braces> = { t3: PanelsTopLeft, opencode: Braces, herdr: SquareTerminal };
export function TrafficLights() {
  return (
    <div className="traffic-lights" aria-hidden>
      <span style={{ background: '#FF5F57' }} />
      <span style={{ background: '#FEBC2E' }} />
      <span style={{ background: '#28C840' }} />
    </div>
  );
}

function previewFor(bot: Bot, running: boolean, awaiting: string | null) {
  if (awaiting) return `Waiting for you: ${awaiting}`;
  if (running && !bot.lastPreview) return 'Working…';
  return bot.lastPreview ?? 'No messages yet';
}

const BotRow = memo(function BotRow({ bot, selected, running, awaiting, tagged, onSelect }: { bot: Bot; selected: boolean; running: boolean; awaiting: string | null; tagged: boolean; onSelect: (id: string) => void }) {
  return (
    <button type="button" className={`bot-row${selected ? ' is-selected' : ''}`} onClick={() => onSelect(bot.id)} aria-current={selected || undefined}>
      <span className="bot-row__avatar">
        <BotAvatarFor bot={bot} size={36} />
        {(running || awaiting || bot.unread > 0) && (
          <span className={`status-dot ${awaiting ? 'is-attention' : running ? 'is-working' : 'is-unread'}`} aria-label={awaiting ? 'Needs attention' : running ? 'Working' : 'Unread activity'} />
        )}
      </span>
      <span className="bot-row__text">
        <span className="bot-row__name">{displayName(bot)}</span>
        {tagged && <SpaceTag spaceId={bot.spaceId} />}
        {running || awaiting
          ? <LiveSignal botId={bot.id} />
          : <span className="bot-row__preview">{previewFor(bot, running, awaiting)}</span>}
      </span>
    </button>
  );
});

export function Sidebar() {
  const bots = useStore((s) => s.bots);
  const live = useStore((s) => s.live);
  const storeSelectedBotId = useStore((s) => s.selectedBotId);
  const view = useConfigUI((s) => s.view);
  const codeApp = useConfigUI((s) => s.codeApp);
  const selectedBotId = view === 'chat' ? storeSelectedBotId : null;
  const user = useStore((s) => s.user);
  const collapsed = useStore((s) => s.sidebarCollapsed);
  const set = useStore((s) => s.set);
  const storeSelectBot = useStore((s) => s.selectBot);
  // Picking a bot (even the one already selected) leaves the Tasks view.
  const selectBot = useCallback((id: string) => { useConfigUI.getState().setView('chat'); storeSelectBot(id); }, [storeSelectBot]);
  const setModal = useStore((s) => s.setModal);
  const [accountMenu, setAccountMenu] = useState(false);
  const logout = async () => { await api.logout().catch(() => {}); location.reload(); };

  const { working, needs } = useActiveBotCount();
  const primary = bots.find((b) => b.isPrimary);
  const activeSpace = useStore(shownSpace);
  // The collapsed rail has no switcher, so it shows every bot rather than hiding some without saying so.
  const others = bots.filter((b) => !b.isPrimary && (collapsed || inSpace(b, activeSpace))).sort((a, b) => b.lastActivityAt - a.lastActivityAt);

  return (
    <aside className={`sidebar${collapsed ? ' is-collapsed' : ''}`}>
      <div className="sidebar__titlebar">
        <TrafficLights />
        <div className="sidebar__controls">
          <button type="button" className="icon-btn icon-btn--plain" onClick={() => set({ sidebarCollapsed: !collapsed })} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} title="Toggle sidebar (⌘B)">
            <Icon name="sidebar" opacity={0.66} />
          </button>
          {!collapsed && (
            <>
              <button type="button" className="icon-btn" onClick={() => setModal('search')} aria-label="Search" title="Search (⌘K)">
                <Icon name="search" opacity={0.66} />
              </button>
              <button type="button" className="icon-btn" onClick={() => setModal('create')} aria-label="New Bot" title="New Bot">
                <Icon name="plus" opacity={0.66} />
              </button>
              <button type="button" className="icon-btn" onClick={() => popOut()} aria-label="Pop out this view" title="Pop out this view into its own window (⇧⌘O / Ctrl+Shift+O)">
                <PopOutIcon />
              </button>
            </>
          )}
        </div>
      </div>

      <div className="sidebar__scroll">
        <button type="button" className={`sidebar-island${view === 'hq' ? ' is-active' : ''}`} onClick={() => useConfigUI.getState().setView('hq')} title={needs > 0 ? `HQ activity: ${needs} need you` : 'HQ activity'} aria-pressed={view === 'hq'}>
          <span className="sidebar-island__icon"><Activity size={18} aria-hidden /></span>
          <span className="sidebar-island__label">HQ activity</span>
          {working + needs > 0 && <span className="sidebar-island__count">{working + needs}</span>}
        </button>
        <button type="button" className={`sidebar-island${view === 'code' ? ' is-active' : ''}`} onClick={() => useConfigUI.getState().setView('code')} title="Code" aria-pressed={view === 'code'}>
          <span className="sidebar-island__icon"><CodeXml size={18} aria-hidden /></span>
          <span className="sidebar-island__label">Code</span>
        </button>
        {CODE_TABS.map(({ id, name }) => {
          const Glyph = CODE_ICONS[id];
          return (
            <button key={id} type="button" className={`sidebar-island is-sub${view === 'code' && codeApp === id ? ' is-active' : ''}`} onClick={() => useConfigUI.getState().openCode(id)} title={name} aria-pressed={view === 'code' && codeApp === id}>
              <span className="sidebar-island__icon"><Glyph size={16} aria-hidden /></span>
              <span className="sidebar-island__label">{name}</span>
            </button>
          );
        })}
        <TasksIsland />
        <button type="button" className={`sidebar-island${view === 'teams' ? ' is-active' : ''}`} onClick={() => useConfigUI.getState().setView('teams')} title="Teams" aria-pressed={view === 'teams'}>
          <span className="sidebar-island__icon"><Users size={18} aria-hidden /></span>
          <span className="sidebar-island__label">Teams</span>
        </button>
        <button type="button" className={`sidebar-island${view === 'buildflow' ? ' is-active' : ''}`} onClick={() => useConfigUI.getState().setView('buildflow')} title="Build-flow" aria-pressed={view === 'buildflow'}>
          <span className="sidebar-island__icon"><HardHat size={18} aria-hidden /></span>
          <span className="sidebar-island__label">Build-flow</span>
        </button>
        <button type="button" className={`sidebar-island is-sub${view === 'homeservice' ? ' is-active' : ''}`} onClick={() => useConfigUI.getState().setView('homeservice')} title="Home Service Team" aria-pressed={view === 'homeservice'}>
          <span className="sidebar-island__icon"><House size={16} aria-hidden /></span>
          <span className="sidebar-island__label">Home Service Team</span>
        </button>
        <button type="button" className={`sidebar-island${view === 'macro' ? ' is-active' : ''}`} onClick={() => useConfigUI.getState().setView('macro')} title="Macro/CRM/Call" aria-pressed={view === 'macro'}>
          <span className="sidebar-island__icon"><LayoutDashboard size={18} aria-hidden /></span>
          <span className="sidebar-island__label">Macro/CRM/Call</span>
        </button>
        <button type="button" className={`sidebar-island${view === 'revopt' ? ' is-active' : ''}`} onClick={() => useConfigUI.getState().setView('revopt')} title="RevOpt Admin" aria-pressed={view === 'revopt'}>
          <span className="sidebar-island__icon"><Briefcase size={18} aria-hidden /></span>
          <span className="sidebar-island__label">RevOpt Admin</span>
        </button>
        {primary && (
          <div className="pinned">
            <button type="button" className={`pinned__tile${selectedBotId === primary.id ? ' is-selected' : ''}`} onClick={() => selectBot(primary.id)} title={displayName(primary)}>
              <span className="pinned__avatar">
                <BotAvatarFor bot={primary} size={collapsed ? 44 : 60} star />
                {live[primary.id]?.isRunning && <span className="status-dot is-working pinned__dot" />}
              </span>
              {!collapsed && <span className="pinned__label">{displayName(primary)}</span>}
              {!collapsed && <LiveSignal botId={primary.id} className="pinned__signal" />}
            </button>
          </div>
        )}
        {!collapsed && <SpaceSwitcher />}
        <div className="bot-list">
          {others.map((b) =>
            collapsed ? (
              <button key={b.id} type="button" className={`bot-rail-item${selectedBotId === b.id ? ' is-selected' : ''}`} onClick={() => selectBot(b.id)} title={displayName(b)}>
                <BotAvatarFor bot={b} size={36} />
              </button>
            ) : (
              <BotRow key={b.id} bot={b} selected={selectedBotId === b.id} running={!!live[b.id]?.isRunning} awaiting={live[b.id]?.awaiting?.reason ?? null} tagged={activeSpace === 'all'} onSelect={selectBot} />
            ),
          )}
          {!collapsed && others.length === 0 && (
            <button type="button" className="bot-list__empty" onClick={() => setModal('create')}>
              <span className="bot-list__empty-plus"><Icon name="plus" size={14} opacity={0.66} /></span>
              <span>
                <span className="bot-row__name">Create a Bot</span>
                <span className="bot-row__preview">Give it a job, like research or inbox triage</span>
              </span>
            </button>
          )}
        </div>
      </div>

      <div className="sidebar__footer">
        <div className="sidebar__fade" />
        {!collapsed && (
          <div className="account">
            <button type="button" className="account__btn" onClick={() => setAccountMenu(!accountMenu)} aria-haspopup="menu" aria-expanded={accountMenu} title={user?.email}>
              <span className="account__initials">{initials(user?.name ?? user?.email ?? '')}</span>
              <span className="account__name">{user?.name ?? user?.email}</span>
            </button>
            {accountMenu && (
              <Menu
                placement="above"
                onClose={() => setAccountMenu(false)}
                items={[
                  { label: 'Settings', hint: '⌘,', onSelect: () => useConfigUI.getState().openAppSettings() },
                  { label: 'Connect apps', onSelect: () => setModal('apps') },
                  { label: 'Log out', danger: true, onSelect: logout },
                ]}
              >
                <div className="menu__header">{user?.email}</div>
              </Menu>
            )}
          </div>
        )}
        <button type="button" className="icon-btn icon-btn--bordered" onClick={() => setModal('apps')} aria-label="Connect apps" title="Connect apps">
          <Icon name="apps" />
        </button>
      </div>
    </aside>
  );
}
