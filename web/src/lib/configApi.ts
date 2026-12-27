import type { BackupParts, BoardCard, BoardStage, BoardEvidence, Bot, BotReview, ComputerState, EngineInfo, LibraryFile, LibrarySkill, Memory, Persona, Project, ProjectSkill, Routine, SavedAvatar, Skill, Subscription, Task, Toolkit, WaitingItem } from '@shared/types';
import { ApiError } from './api';

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'include',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
    throw new ApiError(res.status, msg);
  }
  return res.json() as Promise<T>;
}

/** An access token as the list shows it (server/src/access-tokens.ts). Its value is returned once, when it is made. */
export interface AccessToken { id: string; name: string; prefix: string; scope: 'read' | 'message'; createdAt: number; lastUsedAt: number | null; expiresAt: number | null }
const inSpace = (spaceId: string) => (spaceId ? `?space=${encodeURIComponent(spaceId)}` : '');

/** One row of Settings → Permissions: a tool a bot can call and what it is set to (server/src/agent/tools.ts). */
export interface PolicyItem { tool: string; title: string; description: string; group: string; defaultDecision: 'allow' | 'ask' | 'block'; mode: string }
export type PolicyMode = 'always_allow' | 'needs_approval' | 'blocked' | 'reset';

export interface EvalCase { id: string; setId: string; input: string; expect: string; createdAt: number }
export interface EvalResult { caseId: string; input: string; expect: string; output: string; passed: boolean; why: string }
export interface EvalRun { id: string; setId: string; status: 'running' | 'done' | 'error'; total: number; passed: number; detail: EvalResult[]; error: string | null; startedAt: number; endedAt: number | null }
export interface EvalSet { id: string; botId: string; name: string; note: string; createdAt: number; updatedAt: number; cases: number; lastRun: EvalRun | null }
export interface EvalSetDetail extends EvalSet { caseList: EvalCase[]; runs: EvalRun[] }

export interface SkillVersion { id: string; scope: 'bot' | 'project'; skillId: string; name: string; body: string; note: string; createdAt: number }

export interface SpaceSecret { id: string; spaceId: string | null; name: string; note: string; createdAt: number; updatedAt: number }

export interface Lesson { id: string; botId: string; text: string; source: string; cardId: string | null; timesSeen: number; active: boolean; createdAt: number; updatedAt: number }

export type Role = 'owner' | 'editor' | 'viewer';
export interface AccessMember { id: string; email: string; name: string; addedAt: number; role: Role; capUsd: number }
export interface Budget { limit: number; spent: number; remaining: number; pct: number; over: boolean; alert: boolean }
export interface Usage { usd: number; inputTokens: number; outputTokens: number; events: number; byBot: { botId: string | null; usd: number; events: number }[] }
export interface AccessState { role: Role; members: AccessMember[]; limit: { monthlyUsd: number; alertAt: number }; budget: Budget; usage: Usage }

export type TraceMode = 'full' | 'redacted' | 'off';
export interface Privacy { traceMode: TraceMode; retentionDays: number; updatedAt: number | null }

export interface Checkins { enabled: boolean; times: string[]; timezone: string; instructions: string }

export interface BotSettingsBundle {
  memories: Memory[];
  skills: Skill[];
  routines: Routine[];
  tasks: Task[];
  memory: { lastConsolidatedAt: number | null; historyChars: number; compactAtChars: number; lastCompaction: { method: string; created_at: number } | null };
}

export interface LibraryListing { status: 'ok' | 'asleep' | 'error'; path: string; files: LibraryFile[]; error?: string }

/** What the Grok Bot bridge actually recorded, as the read-only panel shows it. */
export interface GrokCallback { id: number; job_id: string; event: string; status: string; attempts: number; created_at: number; delivered_at: number | null; dead_at: number | null; message: string }
export interface GrokJob {
  id: string; bot_id: string; title: string; status: string; source_ref: string;
  created_at: number; started_at: number | null; finished_at: number | null;
  steps: number; last_step: string | null; final_reply: string | null; end_reason: string | null;
  brief: string; briefCut: boolean; callbacks: GrokCallback[];
}
export interface GrokPanel {
  generatedAt: number;
  jobs: GrokJob[];
  messages: { at: number; botId: string; generation: number; seq: number; text: string; textCut: boolean }[];
  audit: { at: number; ip: string | null; method: string; route: string; status: number; reason: string | null; bot_id: string | null; source_ref: string }[];
  counts: { jobs: number; messages: number; audit: number };
  /** True when older rows exist beyond this page (a LIMIT+1 probe, not a table count). */
  more: { jobs: boolean; messages: boolean; audit: boolean };
  limit: number;
  limitations: { stepTrace: string; messageLink: string; callbacks: string };
}

/** The fields a person sets on a project (everything else is derived by the server). */
export interface ProjectDraft { name: string; description: string; folder: string; instructions: string; harness: string; harnessModel: string | null; spaceId?: string | null }

/** One git worktree of a project's folder (server/src/code-workspace.ts). */
export interface Worktree { path: string; branch: string | null; head: string; detached: boolean; bare: boolean; main: boolean }

/** An agent program a bot can run on (Hermes, or an ACP harness such as Codex). */
export interface HarnessOption { id: string; name: string; subscription: string; installed: boolean }

/** The models an ACP harness offers with its sign-in on the computer. */
export interface HarnessModels { models: { value: string; name: string }[]; current: string | null }

/** One short real turn through a bot's saved settings (see server/src/engine-check.ts). */
export interface EngineCheck { ok: boolean; status: number; ms: number; via: string; reply?: string; error?: string }

export interface ComputerDetails {
  computer: ComputerState;
  screens: { botId: string; screenId: string; lastUsedAt: number }[];
  hibernation: { idleMinutes: number; viewers: number; dryRun: boolean };
}

/** The GTM view's Macro data (server/src/macro-gtm.ts). Companies/contacts come from Macro's CRM when it is on, else from email. */
export interface GtmPerson { name: string | null; email: string }
export interface GtmThread { id: string; subject: string; from: GtmPerson | null; participants: GtmPerson[]; at: string | null; read: boolean; count: number }
export interface GtmCompanyRow { id: string | null; name: string | null; domain: string | null; threads: number; people: number; lastAt: string | null; source: 'crm' | 'email' }
export interface GtmContactRow { id: string | null; name: string | null; email: string | null; company: string | null; lastAt: string | null; source: 'crm' | 'email' }
export interface GtmOverview { crm: boolean; me: string | null; companies: GtmCompanyRow[]; contacts: GtmContactRow[]; threads: GtmThread[] }
export interface GtmCompany { id: string | null; name: string | null; domain: string | null; domains: string[]; description: string | null; contacts: { id: string; name: string | null; email: string | null; lastAt: string | null }[]; threads: GtmThread[] }

/** A provider whose API key can be saved (server/src/provider-keys.ts). A saved key is never sent back. */
export interface KeyProviderRow { id: string; name: string; keyUrl: string; note: string; saved: boolean }
/** An account's own model API keys (server/src/account-keys.ts); `saved` only, never a key. */
export interface MyKeys { computer: boolean; manage: boolean; deepseek?: boolean; keys: KeyProviderRow[] }
export interface KeyList { providers: KeyProviderRow[]; manage?: boolean; failed?: number }

export type BotPatch =Partial<Pick<Bot, 'name' | 'label' | 'description' | 'instructions' | 'avatarShape' | 'avatarColor' | 'avatarImage' | 'effort' | 'mode' | 'spaceId' | 'codeMode' | 'voice' | 'voiceSpeed' | 'voiceLanguage' | 'voiceEngine'>>;

/** The fields of a persona that can be sent when making or changing one. */
export type PersonaInput = Partial<Pick<Persona, 'name' | 'label' | 'description' | 'instructions' | 'avatarImage' | 'voice' | 'voiceSpeed' | 'voiceLanguage'>>;

/** 9Router (Settings > Models). Mirrors server/src/ninerouter.ts; never carries a key back. */
export interface RouterProviderDef { id: string; name: string; group: 'google' | 'free' | 'paid'; note: string; keyUrl: string; extra?: { field: 'accountId'; label: string } }
export interface RouterConnection { id: string; provider: string; name: string; active: boolean; status: string | null; lastError: string | null }
export type RouterFeature = 'rtkEnabled' | 'cavemanEnabled' | 'ponytailEnabled';
export interface RouterInfo {
  status: { configured: boolean; up: boolean; error: string | null; connections: RouterConnection[]; combos: { name: string; models: number }[]; features: Record<RouterFeature, boolean>; exposed: { cloudSync: boolean; tunnel: boolean; requireApiKey: boolean } };
  providers: RouterProviderDef[];
  excluded: { name: string; why: string }[];
  features: Record<RouterFeature, { name: string; note: string }>;
  models: string[];
}
export interface RouterTest { ok: boolean; detail: string }
/** Cloudflare's AI tools (server/src/cloudflare-ai.ts); null for anyone but the computer's owner. Never carries the key. */
export type CloudflareTest = 'model' | 'browser' | 'avatar';
export interface CloudflareStatus {
  ready: boolean; model: string | null; gateway: string | null;
  usage: { requests: number; failed: number; tokens: number; cost: number; more: boolean } | null; usageError: string | null;
}

/** An account's own model sign-in (server/src/user-models.ts). */
export type ModelSignIn = {
  provider: 'claude' | 'codex' | 'grok' | 'gemini'; name: string; signedIn: boolean; plan: string | null;
  pending: { state: 'waiting'; url: string; code: string | null; needsCode: boolean; startedAt: number } | { state: 'error'; error: string } | null;
};

/** Settings → Backups (server/src/github-backup.ts). */
export type BackupConfig = { repo: string; schedule: 'off' | 'hourly' | 'daily' | 'weekly'; hour: number; weekday: number; timezone: string; include: { memory: boolean; hindsight: boolean; threads: boolean; skills: boolean; trace: boolean } };
export type BackupStatus = {
  connected: string | null;
  device: { state: 'idle' } | { state: 'waiting'; code: string; url: string; startedAt: number } | { state: 'done'; account: string | null } | { state: 'error'; error: string };
  config: BackupConfig;
  repoUrl: string | null;
  running: boolean;
  nextAt: number | null;
  last: { at: number; status: 'ok' | 'unchanged' | 'error'; error: string | null; commit: string | null; files: number; note: string | null } | null;
};

export interface AuditRow { id: number; at: number; botId: string | null; actor: string; action: string; target: string | null; outcome: string | null; detail: unknown; traceId: string | null }
export interface AuditPage { rows: AuditRow[]; tracing: boolean; traceUrl: string | null }

export const configApi = {
  backups: () => req<BackupStatus>('GET', '/backups'),
  saveBackups: (c: Partial<Omit<BackupConfig, 'include'>> & { include?: Partial<BackupConfig['include']> }) => req<BackupStatus>('PUT', '/backups', c),
  backupConnect: () => req<{ code: string; url: string }>('POST', '/backups/connect'),
  backupConnectCancel: () => req<{ ok: true }>('DELETE', '/backups/connect'),
  backupDisconnect: () => req<BackupStatus>('POST', '/backups/disconnect'),
  backupRun: () => req<BackupStatus>('POST', '/backups/run'),
  settings: (botId: string) => req<BotSettingsBundle>('GET', `/bots/${botId}/settings`),
  macroStatus: () => req<{ enabled: boolean; signedIn: boolean; expiresAt: number | null; signingIn: boolean }>('GET', '/macro'),
  macroLogin: () => req<{ url: string }>('POST', '/macro/login'),
  macroLoginFinish: (redirect: string) => req<{ enabled: boolean; signedIn: boolean; expiresAt: number | null; signingIn: boolean }>('POST', '/macro/login/finish', { redirect }),
  providerKeys: () => req<KeyList>('GET', '/computer/provider-keys'),
  myKeys: () => req<MyKeys>('GET', '/me/keys'),
  saveMyKey: (id: string, key: string) => req<MyKeys>('PUT', `/me/keys/${id}`, { key }),
  removeMyKey: (id: string) => req<MyKeys>('DELETE', `/me/keys/${id}`),
  saveProviderKey: (id: string, key: string) => req<KeyList>('PUT', `/computer/provider-keys/${id}`, { key }),
  removeProviderKey: (id: string) => req<KeyList>('DELETE', `/computer/provider-keys/${id}`),
  gtmOverview: (q: string, fresh = false) => req<GtmOverview>('GET', `/macro/gtm?q=${encodeURIComponent(q)}${fresh ? '&fresh=1' : ''}`),
  gtmThread: (id: string) => req<{ id: string; messages: { id: string; from: GtmPerson | null; at: string | null; subject: string; body: string }[] }>('GET', `/macro/gtm/thread/${encodeURIComponent(id)}`),
  gtmCompany: (p: { id?: string | null; domain?: string | null }) => req<GtmCompany>('GET', `/macro/gtm/company?${p.id ? `id=${encodeURIComponent(p.id)}` : `domain=${encodeURIComponent(p.domain ?? '')}`}`),
  macroLoginCancel: () => req<{ ok: true }>('DELETE', '/macro/login'),
  teamMembers: () => req<{ owner: boolean; workspaceOwner: string | null; members: { id: string; email: string; name: string; addedAt: number }[] }>('GET', '/team-members'),
  addTeamMember: (email: string) => req<{ member: { id: string; name: string }; botsMoved: number }>('POST', '/team-members', { email }),
  removeTeamMember: (id: string) => req<{ ok: true }>('DELETE', `/team-members/${id}`),
  updateBot: (botId: string, p: BotPatch) => req<{ bot: Bot }>('PATCH', `/bots/${botId}`, p),
  /** Settings → Avatars: the workspace's own avatars, and whether drawing from a prompt is set up. */
  avatars: () => req<{ avatars: SavedAvatar[]; generate: { available: boolean; styles: string[] } }>('GET', '/avatars'),
  saveAvatar: (name: string, image: string) => req<{ avatar: SavedAvatar }>('POST', '/avatars', { name, image }),
  deleteAvatar: (id: string) => req<{ ok: true }>('DELETE', `/avatars/${id}`),
  generateAvatar: (prompt: string, style?: string) => req<{ image: string }>('POST', '/avatars/generate', { prompt, style }),
  /** Settings → Personas. Applying one is updateBot with its fields. */
  personas: () => req<{ personas: Persona[] }>('GET', '/personas'),
  createPersona: (p: PersonaInput) => req<{ persona: Persona }>('POST', '/personas', p),
  updatePersona: (id: string, p: PersonaInput) => req<{ persona: Persona }>('PATCH', `/personas/${id}`, p),
  deletePersona: (id: string) => req<{ ok: true }>('DELETE', `/personas/${id}`),
  deleteBot: (botId: string) => req<{ ok: true }>('DELETE', `/bots/${botId}`),
  makePrimary: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/primary`),
  fresh: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/fresh`),

  deleteMemory: (id: string) => req<{ ok: true }>('DELETE', `/memories/${id}`),

  createSkill: (botId: string, s: Pick<Skill, 'name' | 'description' | 'body'>) => req<{ skill: Skill }>('POST', `/bots/${botId}/skills`, s),
  updateSkill: (id: string, s: Partial<Pick<Skill, 'name' | 'description' | 'body'>>) => req<{ skill: Skill }>('PATCH', `/skills/${id}`, s),
  deleteSkill: (id: string) => req<{ ok: true }>('DELETE', `/skills/${id}`),

  setRoutine: (id: string, enabled: boolean) => req<{ routine: Routine }>('PATCH', `/routines/${id}`, { enabled }),
  runRoutine: (id: string) => req<{ ok: true }>('POST', `/routines/${id}/run`),
  deleteRoutine: (id: string) => req<{ ok: true }>('DELETE', `/routines/${id}`),
  /** Every routine of this account's bots (the project board). */
  allRoutines: () => req<{ routines: Routine[] }>('GET', '/routines'),
  /** A routine that backs the bot up to the account's GitHub backup repo. */
  createBackupRoutine: (botId: string, b: { schedule: 'hourly' | 'daily' | 'weekly'; hour: number; weekday: number; timezone: string; include: BackupParts }) => req<{ routine: Routine }>('POST', `/bots/${botId}/routines/backup`, b),
  /** Copies a routine to other bots; `move` also removes it from this one. */
  sendRoutine: (id: string, botIds: string[], move: boolean) => req<{ ok: true }>('POST', `/routines/${id}/send`, { botIds, move }),
  /** The main bot's check-ins, and the user's standing instructions for them. */
  checkins: () => req<Checkins>('GET', '/checkins'),
  saveCheckins: (p: Partial<Checkins>) => req<Checkins>('PUT', '/checkins', p),
  /** Work waiting behind each bot's current turn. */
  waiting: () => req<{ waiting: WaitingItem[] }>('GET', '/waiting'),
  deleteWaiting: (id: string) => req<{ ok: true }>('DELETE', `/waiting/${id}`),
  sendWaiting: (id: string, botIds: string[]) => req<{ ok: true }>('POST', `/waiting/${id}/send`, { botIds }),

  tasks: () => req<{ tasks: Task[] }>('GET', '/tasks'),
  botTasks: (botId: string) => req<{ tasks: Task[] }>('GET', `/bots/${botId}/tasks`),

  /** The project board. project: an id, 'none' (cards with no project), or leave it out for every card. */
  board: (project?: string) => req<{ cards: BoardCard[] }>('GET', `/board${project ? `?project=${encodeURIComponent(project)}` : ''}`),
  addCard: (c: { title: string; note?: string; stage?: BoardStage; projectId?: string | null; botId?: string | null }) => req<{ card: BoardCard }>('POST', '/board', c),
  /** Each bot's performance review from the board's history over the last `days` days. */
  reviews: (days = 30) => req<{ since: number; days: number; bots: BotReview[] }>('GET', `/board/reviews?days=${days}`),
  updateCard: (id: string, c: Partial<Pick<BoardCard, 'title' | 'note' | 'stage' | 'projectId' | 'botId' | 'position'>> & { reason?: string }) => req<{ card: BoardCard }>('PATCH', `/board/${id}`, c),
  deleteCard: (id: string) => req<{ ok: true }>('DELETE', `/board/${id}`),
  /** Hands the card to its bot and moves it to In progress. */
  startCard: (id: string) => req<{ ok: true; botId: string; card: BoardCard }>('POST', `/board/${id}/start`),

  projects: () => req<{ projects: Project[] }>('GET', '/projects'),
  project: (id: string) => req<{ project: Project; skills: ProjectSkill[] }>('GET', `/projects/${id}`),
  createProject: (p: ProjectDraft) => req<{ project: Project }>('POST', '/projects', p),
  updateProject: (id: string, p: Partial<ProjectDraft>) => req<{ project: Project }>('PATCH', `/projects/${id}`, p),
  deleteProject: (id: string) => req<{ ok: true }>('DELETE', `/projects/${id}`),
  addProjectSkill: (id: string, s: Pick<ProjectSkill, 'name' | 'description' | 'body'>) => req<{ skill: ProjectSkill }>('POST', `/projects/${id}/skills`, s),
  updateProjectSkill: (skillId: string, s: Partial<Pick<ProjectSkill, 'name' | 'description' | 'body'>>) => req<{ skill: ProjectSkill }>('PATCH', `/projects/skills/${skillId}`, s),
  deleteProjectSkill: (skillId: string) => req<{ ok: true }>('DELETE', `/projects/skills/${skillId}`),
  /** Registers the project's folder with the Code workspace (T3) on the server, so it opens there with a terminal. */
  openProjectInCode: (id: string) => req<{ ok: true; folder: string; already: boolean }>('POST', `/projects/${id}/open-code`),

  /** The git worktrees of the project's folder (read-only). `repo: false` when the folder is not a git repository. */
  projectWorktrees: (id: string) => req<{ folder: string; repo: boolean; worktrees: Worktree[] }>('GET', `/projects/${id}/worktrees`),

  /** Whether the computer's GitHub command line (gh) is signed in, and as whom. */
  githubStatus: () => req<{ installed: boolean; signedIn: boolean; account: string | null }>('GET', '/workspace/github'),
  githubRepos: () => req<{ repos: { nameWithOwner: string; description: string; isPrivate: boolean; updatedAt: string }[] }>('GET', '/workspace/github/repos'),
  /** Opens GitHub's sign-in in a terminal on the bot's screen. */
  githubLogin: (botId: string) => req<{ ok: true }>('POST', '/workspace/github/login', { botId }),
  /** Starts signing the computer in to GitHub from the app: the one-time code to confirm at `url`. */
  githubDeviceStart: () => req<{ code: string; url: string }>('POST', '/workspace/github/device'),
  githubDeviceStatus: () => req<{ state: 'idle' } | { state: 'waiting'; code: string; url: string } | { state: 'done'; account: string | null } | { state: 'error'; error: string }>('GET', '/workspace/github/device'),
  githubDeviceCancel: () => req<{ ok: true }>('DELETE', '/workspace/github/device'),
  /** The repository's folder in Projects: the existing checkout, or a fresh clone. */
  openRepo: (repo: string) => req<{ folder: string; existing: boolean }>('POST', '/workspace/github/open', { repo }),
  newFolder: (name: string) => req<{ folder: string }>('POST', '/workspace/folder', { name }),
  cloneRepo: (repo: string, name?: string) => req<{ folder: string }>('POST', '/workspace/clone', { repo, ...(name ? { name } : {}) }),
  newWorktree: (folder: string, branch: string, base?: string) => req<{ folder: string }>('POST', '/workspace/worktree', { folder, branch, ...(base ? { base } : {}) }),
  /** Opens a file a bot linked to (an absolute path on the computer) on that bot's screen. */
  showOnScreen: (botId: string, path: string) => req<{ ok: true; via: 'browser' | 'terminal'; path: string }>('POST', '/workspace/show', { botId, path }),
  /** OpenCode (a terminal agent) or a shell, in the folder, on the bot's screen. */
  openTerminal: (botId: string, folder: string, agent: 'opencode' | 'shell' = 'opencode') => req<{ ok: true; folder: string }>('POST', '/workspace/terminal', { botId, folder, agent }),

  /** The skills already on the computer: Zo's and the primary Hermes agent's. Read-only. */
  skillLibrary: () => req<{ skills: LibrarySkill[] }>('GET', '/launch/skills'),
  /** Library skills turned on for one agent (Settings → Skills); ids from skillLibrary. */
  botLibrarySkills: (botId: string) => req<{ active: string[]; max: number }>('GET', `/bots/${botId}/library-skills`),
  setBotLibrarySkill: (botId: string, skillId: string, on: boolean) => req<{ active: string[]; max: number }>('POST', `/bots/${botId}/library-skills`, { skillId, on }),
  /**
   * Starts work on a bot: records the request in its chat and hands it the brief. A project is optional; without
   * one, `folder` is just told to the bot. `skills` are ids from skillLibrary (at most 8), never skill text.
   */
  launch: (p: { botId: string; prompt: string; projectId?: string | null; folder?: string; skills?: string[] }) => req<{ ok: true; botId: string }>('POST', '/launch/start', p),

  files: (botId: string, path = '', wake = false) => req<LibraryListing>('GET', `/bots/${botId}/files?path=${encodeURIComponent(path)}${wake ? '&wake=1' : ''}`),
  downloadFile: (botId: string, path: string) => req<{ url: string }>('POST', `/bots/${botId}/files/download`, { path }),
  /** Files into the bot's Library, under uploads/; returns the Library paths they were saved as. */
  uploadFiles: async (botId: string, files: File[]): Promise<{ saved: string[] }> => {
    const form = new FormData();
    for (const f of files) form.append('file', f, f.name);
    const res = await fetch(`/api/bots/${botId}/files/upload`, { method: 'POST', credentials: 'include', body: form });
    if (!res.ok) {
      // A batch can fail part way: `saved` then lists the files before the one that failed.
      const body = (await res.json().catch(() => ({}))) as { error?: string; saved?: string[] };
      throw Object.assign(new ApiError(res.status, body.error ?? res.statusText), { saved: body.saved ?? [] });
    }
    return res.json() as Promise<{ saved: string[] }>;
  },

  computerDetails: () => req<ComputerDetails>('GET', '/computer/details'),
  cloudflare: () => req<{ status: CloudflareStatus | null }>('GET', '/computer/cloudflare'),
  testCloudflare: (what: CloudflareTest) => req<RouterTest>('POST', '/computer/cloudflare/test', { what }),
  modelsRouter: () => req<RouterInfo>('GET', '/computer/models-router'),
  addRouterKey: (provider: string, apiKey: string, accountId?: string) => req<{ connection: RouterConnection | null; test: RouterTest }>('POST', '/computer/models-router/keys', { provider, apiKey, accountId }),
  removeRouterKey: (id: string) => req<{ ok: true }>('DELETE', `/computer/models-router/keys/${encodeURIComponent(id)}`),
  setRouterFeature: (feature: RouterFeature, on: boolean) => req<{ ok: true }>('PATCH', '/computer/models-router/features', { feature, on }),
  testRouterModel: (model: string) => req<RouterTest>('POST', '/computer/models-router/test', { model }),
  subscriptions: () => req<{ subscriptions: Subscription[]; local: boolean; own?: boolean }>('GET', '/computer/subscriptions'),
  /** This account's own Claude, ChatGPT and Grok sign-ins (an account that does not own the computer). */
  /** `computer`: these are the computer's sign-ins (its owner's workspace); `manage`: this person may change them. */
  myModels: () => req<{ computer: boolean; manage: boolean; models: ModelSignIn[] }>('GET', '/me/models'),
  startMyModel: (p: ModelSignIn['provider']) => req<{ pending: ModelSignIn['pending'] }>('POST', `/me/models/${p}/start`),
  finishMyModel: (p: 'claude' | 'gemini', code: string) => req<{ models: ModelSignIn[] }>('POST', `/me/models/${p}/finish`, { code }),
  cancelMyModel: (p: ModelSignIn['provider']) => req<{ ok: true }>('DELETE', `/me/models/${p}/start`),
  signOutMyModel: (p: ModelSignIn['provider']) => req<{ models: ModelSignIn[] }>('DELETE', `/me/models/${p}`),
  wake: () => req<{ computer: ComputerState }>('POST', '/computer/ensure'),
  sleep: () => req<{ computer: ComputerState }>('POST', '/computer/suspend'),
  resetScreen: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/screen/reset`),
  /** Tells the bot the person has stopped driving its screen. */
  handback: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/handback`),

  engine: (botId: string) => req<{ engine: EngineInfo }>('GET', `/bots/${botId}/engine`),
  setEngine: (botId: string, p: { provider?: string | null; model?: string | null }) => req<{ engine: EngineInfo }>('PATCH', `/bots/${botId}/engine`, p),
  /** Opens the provider's sign-in flow in a terminal on the bot's screen. */
  engineLogin: (botId: string, provider?: string) => req<{ ok: true }>('POST', `/bots/${botId}/engine/login`, provider ? { provider } : {}),
  claudeLoginStart: (botId: string) => req<{ url: string }>('POST', `/bots/${botId}/engine/claude-login`),
  claudeLoginFinish: (botId: string, code: string) => req<{ engine: EngineInfo }>('POST', `/bots/${botId}/engine/claude-login/finish`, { code }),
  claudeLoginCancel: (botId: string) => req<{ ok: true }>('DELETE', `/bots/${botId}/engine/claude-login`),
  harnesses: () => req<{ harnesses: HarnessOption[] }>('GET', '/harnesses'),
  checkEngine: (botId: string) => req<{ check: EngineCheck }>('POST', `/bots/${botId}/engine/check`),
  setHarness: (botId: string, harness: string, model?: string | null) => req<{ ok: true; harness: string; model: string | null }>('PATCH', `/bots/${botId}/harness`, { harness, ...(model !== undefined ? { model } : {}) }),
  harnessModels: (harness: string) => req<HarnessModels>('GET', `/harnesses/${harness}/models`),
  restartEngine: (botId: string) => req<{ engine: EngineInfo }>('POST', `/bots/${botId}/engine/restart`),
  /** Stops the private screen the agent runs for itself, so its computer work shows on the screen in the app. */
  stopOwnScreen: (botId: string) => req<{ engine: EngineInfo }>('POST', `/bots/${botId}/engine/screen/stop`),

policies: () => req<{ policies: { tool: string; mode: string }[] }>('GET', '/policies'),
  deletePolicy: (tool: string) => req<{ ok: true }>('DELETE', `/policies/${encodeURIComponent(tool)}`),

  // ---- the Four Pillars routes (server/src/routes-pillars.ts) ----

  /** Every tool a bot can call, with its default and current permission. */
  policyCatalog: () => req<{ tools: PolicyItem[] }>('GET', '/pillars/policies/catalog'),
  /** Set one tool's permission; 'reset' puts it back to what it does by default. */
  setPolicy: (tool: string, mode: PolicyMode) => req<{ ok: true; mode: string | null }>('PUT', `/pillars/policies/${encodeURIComponent(tool)}`, { mode }),

  evidence: (cardId: string) => req<{ evidence: BoardEvidence[] }>('GET', `/pillars/board/cards/${cardId}/evidence`),
  addEvidence: (cardId: string, e: { kind: string; label?: string; body?: string; url?: string }) => req<{ evidence: BoardEvidence }>('POST', `/pillars/board/cards/${cardId}/evidence`, e),
  deleteEvidence: (evidenceId: string) => req<{ ok: true }>('DELETE', `/pillars/board/evidence/${evidenceId}`),

  evalSets: (botId?: string) => req<{ sets: EvalSet[] }>('GET', `/pillars/evals${botId ? `?bot=${encodeURIComponent(botId)}` : ''}`),
  evalSet: (id: string) => req<EvalSetDetail>('GET', `/pillars/evals/${id}`),
  createEvalSet: (p: { botId: string; name: string; note?: string }) => req<{ set: EvalSet }>('POST', '/pillars/evals', p),
  updateEvalSet: (id: string, p: { name?: string; note?: string }) => req<{ set: EvalSet }>('PATCH', `/pillars/evals/${id}`, p),
  deleteEvalSet: (id: string) => req<{ ok: true }>('DELETE', `/pillars/evals/${id}`),
  addEvalCase: (setId: string, p: { input: string; expect: string }) => req<{ case: EvalCase }>('POST', `/pillars/evals/${setId}/cases`, p),
  deleteEvalCase: (caseId: string) => req<{ ok: true }>('DELETE', `/pillars/evals/cases/${caseId}`),
  runEvalSet: (id: string) => req<{ run: EvalRun }>('POST', `/pillars/evals/${id}/run`),

  skillVersions: (scope: 'bot' | 'project', skillId: string) => req<{ versions: SkillVersion[] }>('GET', `/pillars/skills/${scope}/${skillId}/versions`),
  restoreSkillVersion: (versionId: string) => req<{ skill: { scope: string; skillId: string; name: string; body: string } }>('POST', `/pillars/skills/versions/${versionId}/restore`),

  spaceApps: (spaceId: string) => req<{ apps: string[] }>('GET', `/pillars/spaces/${spaceId}/apps`),
  setSpaceApp: (spaceId: string, slug: string, enabled: boolean) => req<{ apps: string[] }>('PUT', `/pillars/spaces/${spaceId}/apps`, { slug, enabled }),
  // An empty spaceId means the general secrets.
  secrets: (spaceId: string) => req<{ secrets: SpaceSecret[] }>('GET', `/credentials/secrets${inSpace(spaceId)}`),
  addSecret: (spaceId: string, p: { name: string; value: string }) => req<{ secret: SpaceSecret }>('POST', `/credentials/secrets${inSpace(spaceId)}`, p),
  importSecrets: (spaceId: string, text: string) => req<{ saved: SpaceSecret[]; skipped: { line: number; name: string | null; reason: string }[] }>('POST', `/credentials/secrets/import${inSpace(spaceId)}`, { text }),
  deleteSecret: (spaceId: string, id: string) => req<{ ok: true }>('DELETE', `/credentials/secrets/${id}${inSpace(spaceId)}`),
  accessTokens: () => req<{ tokens: AccessToken[] }>('GET', '/credentials/tokens'),
  createAccessToken: (p: { name: string; scope: AccessToken['scope']; expiresInDays: number | null }) => req<{ token: AccessToken; secret: string }>('POST', '/credentials/tokens', p),
  deleteAccessToken: (id: string) => req<{ ok: true }>('DELETE', `/credentials/tokens/${id}`),

  lessons: (botId: string, onlyActive = false) => req<{ lessons: Lesson[] }>('GET', `/pillars/bots/${botId}/lessons${onlyActive ? '?active=on' : ''}`),
  setLesson: (id: string, active: boolean) => req<{ lesson: Lesson }>('PATCH', `/pillars/lessons/${id}`, { active }),
  deleteLesson: (id: string) => req<{ ok: true }>('DELETE', `/pillars/lessons/${id}`),
  distillLessons: (botId: string) => req<{ lessons: Lesson[]; note: string }>('POST', `/pillars/bots/${botId}/lessons/distill`),

  access: () => req<AccessState>('GET', '/pillars/access'),
  setMemberRole: (memberId: string, role: 'editor' | 'viewer') => req<{ ok: true }>('PUT', `/pillars/members/${memberId}/role`, { role }),
  setMemberCap: (memberId: string, monthlyUsd: number | null) => req<{ ok: true }>('PUT', `/pillars/members/${memberId}/cap`, { monthlyUsd }),
  setSpendLimit: (monthlyUsd: number, alertAt?: number) => req<{ limit: { monthlyUsd: number; alertAt: number }; budget: Budget }>('PUT', '/pillars/access/limit', { monthlyUsd, alertAt }),
  usageHistory: (days = 30) => req<{ days: number; daily: { date: string; usd: number; tokens: number }[] }>('GET', `/pillars/access/usage?days=${days}`),

  privacy: () => req<{ privacy: Privacy }>('GET', '/pillars/privacy'),
  setPrivacy: (p: { traceMode?: TraceMode; retentionDays?: number }) => req<{ privacy: Privacy }>('PUT', '/pillars/privacy', p),
  eraseTrace: (confirm: string, before = 0) => req<{ deleted: number }>('POST', '/pillars/privacy/erase', { confirm, before }),

  connectedApps: () => req<{ connectedApps?: Toolkit[]; connected: string[] }>('GET', '/apps?limit=1'),
  /** Read-only Grok Bot bridge transcript. The server answers 403 unless you own the bridge. */
  grokPanel: () => req<GrokPanel>('GET', '/grok-panel/transcript'),
  audit: (q: { botId?: string; action?: string; before?: number; limit?: number }) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== '') p.set(k, String(v));
    return req<AuditPage>('GET', `/audit?${p}`);
  },
  logout: () => req<{ ok: true }>('POST', '/auth/logout'),
};
