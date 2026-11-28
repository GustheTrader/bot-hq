import { useEffect, useMemo, useState } from 'react';
import type { BoardCard, Bot, TeamMember } from '@shared/types';
import { api, type TeamsResponse } from '../../lib/api';
import { configApi } from '../../lib/configApi';
import { useStore } from '../../store';
import { useVersion } from '../../configStore';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { tierOf } from '../HqView';
import { errText } from '../work/shared';
import { openBotChat } from './openBot';

const ROLE_LABEL: Record<string, string> = { lead: 'Lead', member: 'Member', observer: 'Observer' };
const ENGINE: Record<string, string> = { hermes: 'Hermes', pi: 'Pi', 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode', deepseek: 'DeepSeek' };
const engineOf = (b: Bot) => `${ENGINE[b.harness] ?? b.harness}${b.harness === 'hermes' ? (b.model ? ` · ${b.model}` : '') : b.harnessModel ? ` · ${b.harnessModel}` : ''}`;


const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One person or bot in the chart. Bots open their chat; their dot shows working / waiting on you. */
function Person({ member, bot, open, role }: { member?: TeamMember; bot?: Bot; open: number; role?: string }) {
  const live = useStore((s) => (bot ? s.live[bot.id] : undefined));
  if (bot) {
    const t = tierOf(live);
    return (
      <button type="button" className="org-person" onClick={() => openBotChat(bot.id)} title={`Open ${bot.name}'s chat${bot.description ? `\n${bot.description}` : ''}`}>
        <BotAvatarFor bot={bot} size={24} />
        <span className="org-person__text">
          <span className="org-person__name">{bot.name}{role && <span className={`org-role org-role--${role}`}>{ROLE_LABEL[role] ?? role}</span>}</span>
          <span className="org-person__sub">{bot.label || 'Agent'} · {engineOf(bot)}</span>
        </span>
        {open > 0 && <span className="org-person__load" title={`${open} open card${open === 1 ? '' : 's'} on the board`}>{open}</span>}
        <span className={`org-dot is-${t}`} role="img" aria-label={t === 'needs' ? 'Waiting on you' : t === 'working' ? 'Working' : 'Idle'} />
      </button>
    );
  }
  if (!member) return null;
  return (
    <div className="org-person org-person--human" title={member.label || member.name}>
      <span className="org-initial" aria-hidden>{member.name.trim().charAt(0).toUpperCase() || '?'}</span>
      <span className="org-person__text">
        <span className="org-person__name">{member.name}{role && <span className={`org-role org-role--${role}`}>{ROLE_LABEL[role] ?? role}</span>}</span>
        <span className="org-person__sub">{member.kind === 'user' ? 'You' : member.kind === 'bot' ? 'Bot' : 'Person'}{member.label ? ` · ${member.label}` : ''}</span>
      </span>
    </div>
  );
}

/**
 * The org chart, drawn automatically from what already exists: you at the top, then each workspace, its teams
 * (lead first, then members, observers and people) and the bots that work on their own. It redraws itself when
 * bots, teams or the board change; nothing here is edited by hand.
 */
export function OrgChart() {
  const user = useStore((s) => s.user);
  const bots = useStore((s) => s.bots);
  const spaces = useStore((s) => s.spaces);
  const boardVersion = useVersion('board');
  const rosterVersion = useVersion('roster');
  const [teams, setTeams] = useState<TeamsResponse | null>(null);
  // null until loaded, or when the board could not be read: then no bot shows a load number at all.
  const [cards, setCards] = useState<BoardCard[] | null>(null);
  const [boardError, setBoardError] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Refetch the teams when the bots change or the server says the roster did (members, roles, people).
  const rosterKey = bots.map((b) => `${b.id}:${b.spaceId ?? ''}:${b.memberCount ?? ''}`).join('|');
  // Each effect ignores the answer of a request that a newer one has replaced, so a slow old answer can't win.
  useEffect(() => {
    let current = true;
    api.teams().then((r) => { if (current) { setTeams(r); setError(null); } }).catch((e) => { if (current) setError(errText(e, 'Could not load the teams')); });
    return () => { current = false; };
  }, [rosterKey, rosterVersion]);
  useEffect(() => {
    let current = true;
    configApi.board().then((r) => { if (current) { setCards(r.cards); setBoardError(false); } }).catch(() => { if (current) setBoardError(true); });
    return () => { current = false; };
  }, [boardVersion]);

  const byId = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const openLoad = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of cards ?? []) if (c.botId && c.stage !== 'done') m.set(c.botId, (m.get(c.botId) ?? 0) + 1);
    return m;
  }, [cards]);

  const chart = useMemo(() => {
    if (!teams) return null;
    const agents = bots.filter((b) => b.kind !== 'team');
    const chief = agents.find((b) => b.isPrimary);
    const teamBot = new Map(bots.filter((b) => b.kind === 'team').map((b) => [b.id, b]));
    const onTeam = new Set(teams.teams.flatMap((t) => t.members.filter((m) => m.kind === 'bot').map((m) => m.id)));
    const groups = [{ id: null as string | null, name: 'General', color: 'gray' }, ...spaces.map((s) => ({ id: s.id as string | null, name: s.name, color: s.color }))]
      .map((g) => ({
        ...g,
        teams: teams.teams.filter((t) => (teamBot.get(t.id)?.spaceId ?? null) === g.id),
        solo: agents.filter((b) => !b.isPrimary && !onTeam.has(b.id) && (b.spaceId ?? null) === g.id),
      }))
      .filter((g) => g.teams.length || g.solo.length);
    // Count the people the chart actually shows: everyone on a team (once), not every saved contact.
    const people = new Set(groups.flatMap((g) => g.teams.flatMap((t) => t.members.filter((m) => m.kind !== 'bot').map((m) => `${m.kind}:${m.id}`)))).size;
    return { chief, groups, people, agents: agents.length };
  }, [teams, bots, spaces]);

  if (error) return <div className="card__error" role="alert">{error}</div>;
  if (!chart) return <div className="gw-lede">Loading…</div>;

  const memberRow = (m: TeamMember) => (
    <li key={`${m.kind}:${m.id}`}>
      {m.kind === 'bot' ? <Person bot={byId.get(m.id)} member={m} open={openLoad.get(m.id) ?? 0} role={m.role} /> : <Person member={m} open={0} role={m.role} />}
    </li>
  );

  return (
    <div className="org">
      <p className="gw-lede">Drawn from your workspaces, teams and bots, and kept up to date as they change. {plural(chart.agents, 'bot')} · {plural(chart.groups.reduce((n, g) => n + g.teams.length, 0), 'team')} · {plural(chart.people, 'person', 'people')}. Change roles and members in Teams; a bot's number is its open cards on the board.</p>
      {boardError && <div className="card__error" role="alert">The board could not be read, so open-card numbers are hidden.</div>}
      <div className="org-scroll">
        <div className="org-tree">
          <div className={`org-top${chart.groups.length === 0 ? ' org-top--alone' : ''}`}>
            <div className="org-node org-node--owner">
              <span className="org-initial org-initial--owner" aria-hidden>{user?.name?.trim().charAt(0).toUpperCase() ?? 'Y'}</span>
              <span className="org-person__text">
                <span className="org-person__name">{user?.name ?? 'You'}</span>
                <span className="org-person__sub">Owner · approves the work</span>
              </span>
            </div>
            {chart.chief && (
              <div className="org-node org-node--chief">
                <Person bot={chart.chief} open={openLoad.get(chart.chief.id) ?? 0} />
                <span className="org-node__caption">Chief of staff: reaches every workspace</span>
              </div>
            )}
          </div>
          {chart.groups.length === 0 ? <div className="gw-lede org-empty">No other bots yet. Make one, or a team, and it appears here.</div> : (
            <ul className="org-branches">
              {chart.groups.map((g) => (
                <li key={g.id ?? 'general'} className="org-branch">
                  <div className={`org-space org-space--${g.color}`}>{g.name}</div>
                  <ul className="org-units">
                    {g.teams.map((t) => {
                      const sorted = [...t.members].sort((a, b) => ['lead', 'member', 'observer'].indexOf(a.role) - ['lead', 'member', 'observer'].indexOf(b.role));
                      return (
                        <li key={t.id} className="org-unit">
                          <button type="button" className="org-unit__head" onClick={() => openBotChat(t.id)} title={t.description || `Open ${t.name}'s channel`}>
                            {t.name}<span className="org-unit__count">{t.members.length}</span>
                          </button>
                          {t.label && t.label.trim().toLowerCase() !== 'team' && <div className="org-unit__label">{t.label}</div>}
                          <ul className="org-members">{sorted.length ? sorted.map(memberRow) : <li className="org-unit__label">No members yet</li>}</ul>
                        </li>
                      );
                    })}
                    {g.solo.length > 0 && (
                      <li className="org-unit org-unit--solo">
                        <div className="org-unit__head org-unit__head--plain">Works on their own<span className="org-unit__count">{g.solo.length}</span></div>
                        <ul className="org-members">{g.solo.map((b) => <li key={b.id}><Person bot={b} open={openLoad.get(b.id) ?? 0} /></li>)}</ul>
                      </li>
                    )}
                  </ul>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
