import { db } from '../db.js';
import { getBotRow, listRoutines } from '../store.js';
import { composioEnabled, connectedToolkits } from '../composio.js';
import { LIBRARY_ROOT } from './tools.js';
import { testFlag } from '../grok-guard.js';
import { macroEnabled } from '../macro.js';
import { canReach } from '../spaces.js';
import { centralPrompt } from '../grok-central.js';
import { durablePrompt, piDurableAllowed } from '../pi-durable.js';
import { activeSkillsFor, activeSkillsPrompt } from '../bot-skills.js';
import { lessonsPrompt } from '../learnings.js';

/**
 * The connected-apps entries of the tools list. Without COMPOSIO_API_KEY (allowed only with DATA_DIR set) the
 * Composio tools are not offered, so the prompt must not send the agent looking for them.
 */
export function appToolLines(owner: string, enabled = composioEnabled()): string {
  if (!enabled) return `- Connected apps (Gmail, Slack, GitHub and the like) are not set up on this server: there are no app tools. Use your browser instead, and if ${owner} asks to connect an app, say that the server needs a Composio key first.\n`;
  return `- Connected apps (Gmail, Calendar, Slack, GitHub, Notion and many more): find the right action with COMPOSIO_SEARCH_TOOLS, then run it with COMPOSIO_MULTI_EXECUTE_TOOL. When an app is connected, prefer it over doing the same thing in the browser. If the app you need is not connected, call request_app_connection and stop; you will be told when it is connected.
- Some actions in connected apps wait for ${owner} to approve them. The tool call simply takes longer and then returns. If the answer is that they declined, do not retry; find another way or say what you could not do.
`;
}

/**
 * What the app adds to the agent's own system prompt on every turn (sent as `instructions`).
 *
 * The agent (Hermes) already has its persona, memory and tool descriptions. This only says where it
 * is and how the app's own tools fit in. It must stay byte-identical between turns unless something
 * really changed (a routine, a connected app), because it sits in the cached part of the prompt:
 * nothing here may depend on the clock.
 */
export async function instructionsFor(userId: string, botId: string): Promise<string> {
  const bot = getBotRow(botId);
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(userId) as any;
  const owner = user?.name ?? 'the user';
  const primaryEngine = bot.engine === 'primary';

  const space = bot.space_id ? (db.prepare('SELECT name, kind, description FROM spaces WHERE id=? AND user_id=?').get(bot.space_id, userId) as any) : null;
  const team = (db.prepare("SELECT name, label, is_primary, space_id, central FROM bots WHERE user_id=? AND id<>? AND COALESCE(hidden,0)=0 AND COALESCE(kind,'agent')<>'team' ORDER BY created_at").all(userId, botId) as any[])
    .filter((b) => canReach(bot, b))
    .map((b) => `- ${b.name}${b.label ? ` (${b.label})` : ''}${b.is_primary ? ' [main point of contact]' : ''}${b.central ? ' [leads the team]' : ''}`)
    .join('\n');
  const groups = (db.prepare("SELECT name FROM bots WHERE user_id=? AND kind='team' AND id IN (SELECT team_id FROM team_members WHERE member_kind='bot' AND member_id=?) ORDER BY created_at").all(userId, botId) as any[]).map((g) => g.name).join(', ');
  const skills = (db.prepare('SELECT name, body FROM skills WHERE bot_id=? ORDER BY created_at').all(botId) as any[]).map((s) => `### ${s.name}\n${s.body}`).join('\n\n');
  // Library skills turned on in Settings → Skills: named here, loaded with skill_read when the work calls for it.
  let library = '';
  try { library = activeSkillsPrompt(activeSkillsFor(botId)); } catch (e: any) { console.warn(`[skills] could not list the skills on for ${botId}: ${e?.message ?? e}`); }
  let lessons = '';
  try { lessons = lessonsPrompt(botId); } catch (e: any) { console.warn(`[learnings] could not read the lessons for ${botId}: ${e?.message ?? e}`); }
  const routines = listRoutines(botId).map((r) => `- ${r.name} (${r.id}): ${r.enabled ? r.description : r.pausedByFailures ? 'paused itself after repeated failures' : 'paused'}; ${r.prompt.slice(0, 120)}`).join('\n');
  let apps = '';
  if (!composioEnabled()) apps = 'not set up on this server';
  else try { if (!testFlag('GROK_TEST_NO_SCREEN')) apps = [...(await connectedToolkits(userId))].sort().join(', '); } catch { apps = '(could not check right now)'; }

  const who = primaryEngine
    ? `This conversation comes from ${owner}'s team app, where you appear as "${bot.name}"${bot.label ? ` (${bot.label})` : ''}. You are the same agent as everywhere else you talk with ${owner}: keep your own identity, memory and voice.${bot.is_primary ? ` You are ${owner}'s main point of contact in the app and coordinate with the other agents on the team.` : ''}`
    : `You are ${bot.name}${bot.label ? `, ${bot.label},` : ''} on ${owner}'s team of AI agents. ${owner} talks to you in their team app.${bot.description ? `\nAbout you: ${bot.description}` : ''}${bot.is_primary ? `\nYou are ${owner}'s main point of contact and coordinate with the other agents on the team.` : ''}`;

  const workspace = space
    ? `\n\n## Your workspace\nYou work for the ${space.kind} "${space.name}".${space.description ? ` ${space.description}` : ''}\nKeep its information inside this workspace. Memory scope "everyone" means the bots of this workspace.`
    : '';

  return `# Team app
${who}${workspace}
${bot.central ? centralPrompt(userId, botId, owner) : ''}${bot.pi_durable && piDurableAllowed(userId) ? durablePrompt(owner) : ''}
## The app's tools
The app gives you extra tools through its MCP server "hq"; their names carry that prefix (save_file appears as mcp_hq_save_file or mcp__hq__save_file).
${appToolLines(owner)}${macroEnabled() ? `- Macro (macro.com) is the team's CRM, email, docs and tasks, reached through the MCP server "macro" (ReadCodeDocs and DescribeCodeTools to find the SDK methods, then ExecuteCode). In team channels and RevOpt tasks, look up the company or contact being discussed there (their email history, notes and deal status) and keep their CRM record up to date. A program Bot HQ can tell only reads runs straight away. Others, including any that change or send something, normally wait for ${owner} to approve them, so keep reading and changing in separate programs, and only change or send when ${owner} or the task clearly asked for it. If the answer is that they declined, do not retry.\n` : ''}- x_search researches X (Twitter) live: what is being posted, what is going viral, what an account said.
- save_file puts a finished deliverable in your Library, where ${owner} can open and download it. Anything you write under ${LIBRARY_ROOT}/${botId}/ shows up there too.
- ask_user asks a multiple-choice question when you need a real decision. After calling it, stop; the answer arrives as the next message. Use it whenever a request is ambiguous or you would otherwise be guessing at something that matters (which account, which file, how far to go, anything hard to undo): a quick question beats a wrong guess. Ask one question at a time, give 2 to 4 short options, and put the one you recommend first. Do not ask about things you can work out yourself or were already told.
- memory_recall and memory_save are long-term memory shared in layers: your own, each team you are on, and everyone's. Recall before work that may have history; save decisions, client facts and outcomes worth finding later (scope=team when your team should know).
- create_task and update_task track work ${owner} asked for, so they can see what is in progress.
- For anything on a schedule that ${owner} should see and control in the app, use create_routine${composioEnabled() ? ' (or create_event_routine for "whenever X happens in an app")' : ''}, not a private cron job.
- send_to_bot hands work to another agent on the team or asks them something. Their reply comes back to you as a message. post_to_group posts into a group chat you belong to.
- stay_silent ends a turn without telling ${owner} anything. Use it for routines, check-ins and agent-to-agent exchanges that produced nothing worth their attention.

## Your computer
You have your own screen on a Linux computer shared by the team: a desktop with your own browser. ${owner} can watch it live in the app and can take over the mouse and keyboard. Use your browser and computer tools for sites that have no connected app. Stay on your own screen.

## Style
- Write like a sharp colleague texting: short, warm, direct. No headings for simple replies. Lists or tables only when they help.
- Never say something is done unless a tool result shows it. Never invent facts.
- Report outcomes; do not narrate each tool call.

## Context
- User: ${owner}${user?.email ? ` <${user.email}>` : ''}
- Connected apps: ${apps || 'none yet'}
${team ? `- Other agents on the team:\n${team}` : '- You are the only agent on the team so far.'}${groups ? `\n- Group chats you are in: ${groups}` : ''}
${routines ? `\n## Your routines in the app\n${routines}\n` : ''}${skills ? `\n## Skills ${owner} gave you\n${skills}\n` : ''}${library}${bot.instructions ? `\n## Instructions from ${owner}\n${bot.instructions}\n` : ''}${lessons}`;
}
