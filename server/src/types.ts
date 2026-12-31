// Shared API contract between server and web (web imports these as types only).

export type AvatarShape =
  | 'blob' | 'pebble' | 'bean' | 'egg' | 'squircle' | 'tablet' | 'capsule' | 'cylinder' | 'hex'
  | 'gem' | 'crystal' | 'wedge' | 'shield' | 'dome' | 'arch' | 'cloud' | 'teardrop' | 'leaf'
  | 'square' | 'sparkle' | 'clover' | 'flower' | 'heart' | 'house' | 'star';

export type AvatarColor =
  | 'black' | 'brown' | 'red' | 'orange' | 'yellow' | 'green' | 'cyan' | 'blue' | 'violet' | 'magenta' | 'gray';

/**
 * The signed-in person. `id` is the workspace they work in (their own, or the owner's when they are a member),
 * so every query scoped by user id sees the shared workspace; `actorId` is always the person themselves.
 */
export interface User {
  id: string; email: string; name: string; avatarUrl: string | null;
  actorId?: string;
  /** Set for a member: the workspace owner's name. */
  workspaceOwner?: string | null;
}
/** A person on the team who does not sign in yet (mirrors whatsapp/handy-man style roster entries). */
export interface Human {
  id: string;
  name: string;
  email: string | null;
  createdAt: number;
}

export type SpaceKind = 'business' | 'project';

/** A workspace for one business or project. Bots, teams and projects belong to at most one; none = "General". */
export interface Space { id: string; name: string; kind: SpaceKind; description: string; color: string; botCount: number; projectCount: number; createdAt: number }

export interface Bot {
  id: string;
  /** The workspace this bot or team belongs to; null = General. */
  spaceId?: string | null;
  name: string;
  label: string;
  description: string;
  instructions: string;
  avatarShape: AvatarShape;
  avatarImage?: string | null;
  avatarColor: AvatarColor;
  mode: 'personal' | 'teammate';
  isPrimary: boolean;
  /** Bot Central: the lead on the account's own Grok sign-in, with a page of its own. */
  central?: boolean;
  /** Hermes + Pi: hands long jobs to a durable worker, with a page of its own under Bot Central. */
  piDurable?: boolean;
  /** 'team' = a team channel (its members answer instead of the bot itself). */
  kind?: 'agent' | 'team';
  /** Team channels only: how many members are on the team. */
  memberCount?: number;
  pinned: boolean;
  effort: 'low' | 'medium' | 'high' | 'xhigh';
  /** Voice chat settings: xAI voice id, speed multiplier (0.7–1.5), BCP-47 language or 'auto'. */
  voice: string;
  voiceSpeed: number;
  voiceLanguage: string;
  voiceEngine: VoiceEngine;
  /** Hermes engine: model id and provider for this bot; null = the engine's default. */
  model: string | null;
  provider: string | null;
  /** The agent program that runs this bot's turns: Hermes (the default) or an ACP harness. */
  harness: string;
  /** The model picked for a non-Hermes harness; null keeps that harness's own default. */
  harnessModel: string | null;
  /** Code Mode pilot: the bot writes scripts against the app's tools (run_code) instead of calling each tool. */
  codeMode?: boolean;
  generation: number;
  unread: number;
  lastPreview: string | null;
  lastActivityAt: number;
  createdAt: number;
}

/** A transcript row. `seq` orders rows; `updatedSeq` is a per-bot revision counter (rows are rewritten while streaming). *//**
 * A member of a team. `bot` members are Hermes agents with their own screen; `human` members
 * are people on the team who read the team channel but have no agent of their own.
 */
export type TeamMember = BotMember | HumanMember;

export interface BotMember {
  kind: 'bot';
  id: string;
  name: string;
  label: string;
  role: TeamRole;
  avatarShape?: AvatarShape;
  avatarColor?: AvatarColor;
  avatarImage?: string | null;
}

/** A person on a team. `human` is a teammate without a sign-in; `user` is the account owner. */
export interface HumanMember {
  kind: 'human' | 'user';
  id: string;
  name: string;
  label: string;
  role: TeamRole;
}

/**
 * Role on a team.
 *
 * - `lead` — the bot that speaks first when a message has no @mention.
 * - `member` — answers when @mentioned, or as a fallback responder.
 * - `observer` — read-only. Never picked as a responder; only runs when @mentioned by name.
 */
export type TeamRole = 'lead' | 'member' | 'observer';

/** A team's standing context, shown above the roster in the team UI. */
export interface TeamBrief {
  text: string;
  updatedAt: number | null;
}

export interface TeamRosterResponse {
  team: { id: string; name: string };
  members: TeamMember[];
  brief: TeamBrief;
}
/**
 * RevOpt Admin: revenue-operations tasks owned by a team. The catalog mixes two kinds of work
 * and a person on one screen decides what to run.
 *
 * - `email` — an inbox-action task (triage, reply, follow-up, sequence step).
 * - `crm` — a pipeline-action task (enrich, advance stage, log activity, open a deal).
 * - `other` — anything that is not mail or pipeline (a report, an ops chore).
 */
export type RevOptKind = 'email' | 'crm' | 'other';
export type RevOptStatus = 'todo' | 'running' | 'review' | 'done' | 'blocked';
export type RevOptPriority = 'low' | 'normal' | 'high' | 'urgent';

export interface RevOptTask {
  id: string;
  teamId: string;
  teamName: string;
  botId: string | null;
  botName: string | null;
  kind: RevOptKind;
  status: RevOptStatus;
  priority: RevOptPriority;
  title: string;
  detail: string;
  /** The counterparty the task acts on: an email address, a domain, or a CRM record id. */
  target: string;
  payload: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  dueAt: number | null;
  /** The transcript row this task dispatched, if any. */
  rowSeq: number | null;
}

export interface RevOptSummary {
  total: number;
  byStatus: Record<RevOptStatus, number>;
  byKind: Record<RevOptKind, number>;
  /** Tasks that are `running` or in `review`, newest first. */
  active: RevOptTask[];
}



export interface Row {
  botId: string;
  generation: number;
  seq: number;
  updatedSeq: number;
  kind: RowKind;
  body: RowBody;
  createdAt: number;
}

export type RowKind = 'message' | 'tool-call' | 'card' | 'event' | 'notice';

export type RowBody =
  | MessageBody
  | ToolCallBody
  | CardBody
  | EventBody
  | NoticeBody;

export interface MessageBody {
  type: 'message';
  role: 'user' | 'assistant';
  text: string;
  streaming?: boolean;
  /** Set when a message came from another bot, a routine or a voice call rather than the user typing. */
  from?: { kind: 'bot' | 'routine' | 'voice'; id: string; name: string };
  /** Who typed it, when a workspace member (not the owner) sent it. */
  author?: string;
  citations?: { url: string; title?: string }[];
}

export interface ToolCallBody {
  type: 'tool-call';
  callId: string;
  name: string;
  /** Human phrase, e.g. "Clicking on screen". */
  label: string;
  status: 'running' | 'done' | 'error' | 'awaiting-approval' | 'denied';
  args?: unknown;
  summary?: string;
  /** Data URL thumbnail for computer actions. */
  screenshot?: string;
}

export type CardBody =
  | {
      type: 'card';
      card: 'approval';
      approvalId: string;
      title: string;
      detail: string;
      tool: string;
      toolkit?: string;
      toolkitName?: string;
      logo?: string;
      args: unknown;
      status: 'pending' | 'allowed' | 'always' | 'denied' | 'expired';
    }
  | {
      type: 'card';
      card: 'question';
      question: string;
      options: string[];
      status: 'pending' | 'answered' | 'dismissed';
      answer?: string;
    }
  | {
      type: 'card';
      card: 'connect';
      toolkit: string;
      toolkitName: string;
      logo?: string;
      reason: string;
      status: 'pending' | 'connected' | 'skipped';
    }
  | {
      type: 'card';
      card: 'draft';
      channel: 'email' | 'slack' | 'message';
      to: string;
      subject?: string;
      text: string;
      approvalId: string;
      status: 'pending' | 'sent' | 'discarded';
    };

export interface EventBody {
  type: 'event';
  event: 'routine-created' | 'routine-updated' | 'routine-run' | 'task-changed' | 'bot-message' | 'conversation-cleared' | 'computer' | 'voice-call';
  text: string;
  ref?: string;
  /** voice-call only: the call record (set on the end-of-call row). */
  call?: VoiceCallRecord;
}

export interface VoiceCallRecord {
  id: string;
  phase: 'started' | 'ended';
  durationMs?: number;
  summary?: string;
  transcript?: { role: 'user' | 'assistant'; text: string }[];
  tasks?: string[];
}

/** Who runs a bot's voice calls: xAI's Grok voice, the self-hosted stack answering with the Ollama model, or whichever works. */
export type VoiceEngine = 'auto' | 'grok' | 'ollama';
/** `ready`: this server is set up for it. */
export interface VoiceEngineOption { id: VoiceEngine; name: string; ready: boolean }
export interface VoiceOption { id: string; name: string; gender?: string }

export interface NoticeBody { type: 'notice'; text: string; tone?: 'info' | 'warn' | 'error' }

export type ActivityKind =
  | 'thinking' | 'working' | 'searching_web' | 'reading_web' | 'browsing_web' | 'on_its_computer'
  | 'running_commands' | 'waiting_on_command' | 'messaging_named' | 'connecting_service'
  | 'waiting_for_you' | 'drafting_file' | 'remembering';

export interface LiveState {
  botId: string;
  grokJobId?: string | null;
  isRunning: boolean;
  activity: { kind: ActivityKind; detail?: string; since: number } | null;
  awaiting: { reason: string; since: number } | null;
  startedAt: number | null;
  /** Short line from the model's live reasoning, shown next to "Thinking". */
  caption?: string | null;
  /** Tool calls made so far in the current turn. */
  steps?: number;
  /** A multiple-choice question the bot asked (ask_user) and is still waiting on, so any screen can show and answer it. */
  question?: { seq: number; question: string; options: string[] } | null;
}

export interface Routine {
  id: string; botId: string; name: string; prompt: string; schedule: string; timezone: string;
  enabled: boolean; nextRunAt: number | null; lastRunAt: number | null; description: string;
  /** Set when Bot HQ runs it itself instead of the bot: 'github-backup' pushes the bot to the account's GitHub backup repo. */
  action: 'github-backup' | null;
  /** What a 'github-backup' routine includes. */
  backup: BackupParts | null;
  /** When a run was due that never started (the server was down, say); null when none was missed. */
  overdueSince: number | null;
  /** How the latest run ended; null while it is queued or running, or when that is not known. 'skipped': it never ran. */
  lastStatus: 'ok' | 'failed' | 'stopped' | 'skipped' | null;
  /** Why the latest run failed, in one short line. */
  lastError: string | null;
  /** Failed runs in a row. */
  failureCount: number;
  /** It paused itself after failing too many times in a row. */
  pausedByFailures: boolean;
}

/** The parts of a bot a backup routine pushes: its memories, its skills, and its trace (chats plus each tool step). */
export interface BackupParts { memory: boolean; skills: boolean; trace: boolean }

/** Work waiting in a bot's queue behind the turn it is on: it can be deleted, or sent to other bots instead. */
export interface WaitingItem {
  id: string; botId: string;
  kind: 'user' | 'bot' | 'routine' | 'system' | 'grok';
  /** One line saying what it is, e.g. "From Software Factory" or "Routine: Weekly recap". */
  label: string;
  text: string;
  /** Whether it can be sent to another bot (a Grok Bot job belongs to its bot). */
  movable: boolean;
  queuedAt: number;
}

export interface Task { id: string; botId: string; title: string; state: 'working' | 'needs_input' | 'done'; note: string; updatedAt: number }

/**
 * A project: a named piece of ongoing work with its own notes, skills and a default engine. `folder` is
 * advisory text (a path on the bot's computer that the brief tells the bot about); the server never opens it.
 */
export interface Project {
  id: string;
  /** The workspace it belongs to; null = General. */
  spaceId?: string | null;
  name: string;
  description: string;
  folder: string;
  /** Standing notes every bot reads when work starts here. */
  instructions: string;
  /** Default engine for work started in this project: Hermes or an ACP harness id. */
  harness: string;
  /** Model picked for that harness; null keeps the harness's own default. */
  harnessModel: string | null;
  skillCount: number;
  createdAt: number;
  updatedAt: number;
}

/** A column on the project board. Only a person moves a card into (or out of) Done. */
export type BoardStage = 'backlog' | 'todo' | 'doing' | 'review' | 'done';

/** A card on the project board: a piece of work, optionally in a project and assigned to one bot. */
export interface BoardCard {
  id: string;
  projectId: string | null;
  botId: string | null;
  title: string;
  note: string;
  stage: BoardStage;
  position: number;
  /** 'user', or 'bot:<id>' when a bot added it. */
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

/** A bot's performance review, worked out from the board's history over a period. Times are in ms; null = no data. *//**
 * Proof attached to a board card: a diff, a screenshot, test output, a link or a note. What the person needs to
 * check the work without hunting for it. A bot attaches these as it hands the card back to Review.
 */
export type EvidenceKind = 'diff' | 'screenshot' | 'test' | 'link' | 'note';
export interface BoardEvidence {
  id: string;
  cardId: string;
  kind: EvidenceKind;
  label: string;
  /** Test output, a diff, a note; empty for a link or a screenshot. */
  body: string;
  /** Where to look (a URL, a file path); empty for test output and notes. */
  url: string;
  /** 'user', or 'bot:<id>'. */
  createdBy: string;
  createdAt: number;
}


export interface BotReview {
  botId: string;
  name: string;
  /** Cards it started, cards it handed in for review, and the person's decisions on them. */
  started: number;
  handedIn: number;
  approved: number;
  sentBack: number;
  /** Share of approved cards that were never sent back first (0–1). */
  firstPassRate: number | null;
  avgReviewWaitMs: number | null;
  avgCycleMs: number | null;
  open: number;
  inReview: number;
  /** In progress with no change for 3+ days. */
  stuck: number;
  /** Why the person sent work back, newest first. */
  feedback: { cardId: string; title: string; reason: string; at: number }[];
  verdict: 'new' | 'strong' | 'steady' | 'coaching';
  summary: string;
  /** Research Lab runs it made in the period (null when none). */
  research?: { runs: number; done: number; failed: number; waiting: number; avgCited: number | null; madeUpCitations: number; unsupportedAxioms: number } | null;
}

/** A skill that belongs to a project (unlike a bot's own skills, any bot working in the project gets it). */
export interface ProjectSkill { id: string; projectId: string; name: string; description: string; body: string; createdAt: number; updatedAt: number }

/** The library's own sources: Zo's workspace Skills folder, the primary Hermes agent's skills, Anthropic's public skills. */
export type BuiltinSkillSource = 'zo' | 'hermes' | 'anthropic';
/** Where a library skill lives: a built-in source, or the key of a skill pack (server/skill-packs.json), e.g. "superpowers". */
export type SkillSource = BuiltinSkillSource | (string & {});

/** A skill that already exists on the computer (read-only). `id` is the only handle: `zo:<folder>`, `hermes:<category>/<folder>`, `anthropic:<folder>` or `<pack>:<path>`. */
export interface LibrarySkill {
  id: string;
  source: SkillSource;
  /** What to call the source on screen ("Zo", "Superpowers"); a pack's label comes from its entry in the pack list. */
  sourceLabel?: string;
  name: string;
  description: string;
  /** Hermes groups skills in category folders; Zo's are flat. Empty when there is none. */
  category: string;
}

export interface Memory { id: string; botId: string; text: string; createdAt: number; source?: 'chat' | 'learned' }

export interface Skill { id: string; botId: string; name: string; description: string; body: string; createdAt: number; updatedAt: number }

export interface LibraryFile { name: string; size: number; modifiedAt: number; isDir: boolean }

export interface ComputerState {
  status: 'absent' | 'creating' | 'starting' | 'running' | 'suspending' | 'suspended' | 'resuming' | 'error' | 'stopped';
  orgoId: string | null;
  error: string | null;
  /** One screen per bot on the shared computer. width/height are the screen's pixel size. */
  screens: { botId: string; screenId: string; width?: number; height?: number; /** The display is stopped to save memory; the next turn or viewer starts it again. */ asleep?: boolean }[];
  /** How many bots can have their own screen at once. */
  maxScreens?: number;
}

/** A model provider Hermes can use (subscription sign-in or API key). */
export interface EngineProvider {
  id: string;
  name: string;
  kind: 'subscription' | 'api_key';
  connected: boolean;
  /** Suggested model ids for this provider. */
  models: string[];
}

/** A model subscription or key on the bots' computer, as Settings shows it. Never carries a token. */
export interface Subscription {
  id: string;
  name: string;
  /** The plan name ('Plus', 'Pro', …), when the sign-in records one. */
  plan: string | null;
  /** When the plan runs out or renews (ISO date), when known. */
  renews: string | null;
  kind: 'subscription' | 'api_key';
  /** The agent programs that can use it, and whether each is signed in (null: could not tell). */
  harnesses: { name: string; signedIn: boolean | null }[];
}

/** The Hermes agent that runs one bot. */
export interface EngineInfo {
  botId: string;
  /** Hermes profile name ('default' for the primary bot). */
  profile: string;
  status: 'ready' | 'starting' | 'stopped' | 'error';
  error: string | null;
  model: string | null;
  provider: string | null;
  version: string | null;
  providers: EngineProvider[];
  /** Hermes is running a private screen of its own for this agent, so its computer work is not on the screen the app shows. */
  ownScreen: boolean;
}

export interface Toolkit {
  slug: string; name: string; logo?: string; description?: string; categories: string[];
  managedAuth: boolean; noAuth: boolean; connected: boolean;
}

/** Server-sent events on GET /api/events */
export type ServerEvent =
  | { type: 'hello'; serverTime: number }
  | { type: 'rows'; botId: string; generation: number; rows: Row[] }
  | { type: 'cleared'; botId: string; generation: number }
  | { type: 'live'; state: LiveState }
  | { type: 'roster' }
  | { type: 'bot'; bot: Bot }
  | { type: 'computer'; state: ComputerState }
  | { type: 'routines'; botId: string }
  | { type: 'waiting'; botId: string }
  | { type: 'tasks'; botId: string }
  /** The Jobs page: a job moved, or a question for the owner was asked or answered (job-gate.ts). */
  | { type: 'jobs' }
  | { type: 'board' }
  | { type: 'memories'; botId: string }
  | { type: 'connections' }
  | { type: 'services' }
  /** Work handed off on a voice call ended (voice.ts): `note` is the [work_landed] text the call should say. */
  | { type: 'voice-landed'; botId: string; callId: string; taskSeq: number; outcome: 'completed' | 'needs_input' | 'failed' | 'stopped' | 'removed'; note: string }
  | { type: 'ping' };

// ---- supervised services (server/src/supervisor.ts, GET /api/services)

export type HealthKind = 'http' | 'tcp' | 'redis';

export type ServiceState =
  | 'starting' // spawned, waiting for its first healthy answer
  | 'up'
  | 'unhealthy' // running, but health checks are failing
  | 'restarting' // waiting to start again (backoff)
  | 'stopped'
  | 'down' // watched only: not answering
  | 'unknown'; // watched only: not checked yet

export interface ServiceEvent { at: number; service: string; label: string; kind: 'started' | 'exited' | 'restarting' | 'unhealthy' | 'up' | 'down' | 'stopped'; detail: string }

export interface ServiceStatus {
  name: string;
  label: string;
  managed: boolean;
  state: ServiceState;
  pid: number | null;
  /** When the current state began. */
  since: number;
  /** When the running process started (managed, running). */
  startedAt: number | null;
  starts: number;
  restarts: number;
  lastExit: { code: number | null; signal: string | null; at: number } | null;
  lastReason: string | null;
  nextStartAt: number | null;
  health: { kind: HealthKind; target: string; ok: boolean | null; at: number | null; error: string | null; failures: number } | null;
  log: string | null;
}

/** GET /api/services. `now` is the server's clock, so uptimes and countdowns do not depend on the browser's. */
export interface ServicesView { enabled: boolean; error: string | null; services: ServiceStatus[]; events: ServiceEvent[]; now?: number }

/** Settings → Personas: a saved look, personality and voice that can be applied to any bot (routes-avatars.ts). */
export interface Persona {
  id: string; name: string; label: string; description: string; instructions: string;
  /** A portrait preset (`preset:<n>`) or a JPEG data URL; null keeps the bot's own. */
  avatarImage: string | null;
  /** Voice chat settings; null keeps the bot's own. */
  voice: string | null; voiceSpeed: number | null; voiceLanguage: string | null;
  createdAt: number; updatedAt: number;
}

/** Settings → Avatars: one the person made (from a prompt or a photo); `image` is a 384×384 JPEG data URL. */
export interface SavedAvatar { id: string; name: string; image: string }
