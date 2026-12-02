// First: fills process.env from config.json before anything below reads it (see profile.ts).
import { EXAMPLE_SESSION_SECRET, parseComputerProvider, persistentSecret, profile } from './profile.js';
import fs from 'node:fs';

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env ${name}`);
  return v;
}

/** A secret from NAME, or from the file named by NAME_FILE (so keys need not sit in .env). */
function secret(name: string): string {
  const direct = process.env[name];
  if (direct) return direct;
  const file = process.env[`${name}_FILE`];
  if (file) return fs.readFileSync(file, 'utf8').trim();
  throw new Error(`Missing env ${name} (or ${name}_FILE)`);
}

/** An optional key: NAME, or the file named by NAME_FILE, or '' (the feature that needs it says so when used). */
function optionalSecret(name: string): string {
  const direct = process.env[name]?.trim();
  if (direct) return direct;
  const file = process.env[`${name}_FILE`];
  return file ? fs.readFileSync(file, 'utf8').trim() : '';
}

/**
 * The legacy layout (DATA_DIR unset, the Zo server) keeps today's hard requirements. With DATA_DIR set the server
 * boots with nothing else: the model and connector keys become optional and the session secret is made once and
 * kept in $DATA_DIR/secrets/session_secret.
 */
const legacy = profile.legacy;

/**
 * Where the bots' screens come from: an Orgo cloud computer, or this machine itself. Legacy: local only when
 * COMPUTER_PROVIDER=local. DATA_DIR: this machine unless COMPUTER_PROVIDER=orgo (Orgo needs a key, so it is never
 * the silent default of a fresh data folder).
 */
const computerProvider = parseComputerProvider(process.env.COMPUTER_PROVIDER, legacy);

/** DATA_DIR mode: SESSION_SECRET when given (not the .env.example placeholder), else the generated one. */
function dataDirSessionSecret(): string {
  const given = optionalSecret('SESSION_SECRET');
  if (given && given !== EXAMPLE_SESSION_SECRET) return given;
  if (given) console.warn(`[profile] SESSION_SECRET is the placeholder from .env.example; using the generated secret in ${profile.paths.secrets} instead`);
  return persistentSecret('session_secret');
}

const configuredMaxBots = Number(process.env.MAX_BOTS ?? 4);
const hermesHome = process.env.HERMES_HOME_PRIMARY ?? profile.paths.hermesHome;

export const env = {
  /** local | cloud (MODE, default cloud). */
  mode: profile.mode,
  /** The one data folder (DATA_DIR), or null for the legacy Zo layout. */
  dataDir: profile.dataDir,
  port: Number(process.env.PORT ?? 8787),
  appUrl: process.env.APP_URL ?? 'http://localhost:5173',
  /** Public URL of this server, used for OAuth callbacks. */
  serverUrl: process.env.SERVER_URL ?? `http://localhost:${process.env.PORT ?? 8787}`,
  /**
   * Public wss:// address of this server, for when the web app is served from another host that cannot
   * pass WebSockets on (e.g. Vercel). The screen viewer then connects here directly with a short-lived ticket.
   */
  publicWsUrl: (process.env.PUBLIC_WS_URL ?? '').replace(/\/+$/, ''),
  xaiKey: legacy ? req('XAI_API_KEY') : optionalSecret('XAI_API_KEY'),
  xaiModel: process.env.XAI_MODEL ?? 'grok-4.7',
  /** Optional OpenAI key: voice falls back to OpenAI realtime/TTS/STT when xAI runs dry. */
  openaiKey: (process.env.OPENAI_API_KEY?.trim() || (process.env.OPENAI_API_KEY_FILE ? fs.readFileSync(process.env.OPENAI_API_KEY_FILE, 'utf8').trim() : '')),
  /** 'auto' (default) tries xAI then OpenAI; 'xai' or 'openai' pins one. */
  voiceProvider: (process.env.VOICE_PROVIDER ?? 'auto').toLowerCase(),
  composioKey: legacy ? req('COMPOSIO_API_KEY') : optionalSecret('COMPOSIO_API_KEY'),
  computerProvider,
  orgoKey: computerProvider === 'orgo' ? secret('ORGO_API_KEY') : (process.env.ORGO_API_KEY ?? ''),
  sessionSecret: legacy ? req('SESSION_SECRET') : dataDirSessionSecret(),
  devLogin: process.env.DEV_LOGIN === '1',
  dbPath: process.env.DB_PATH ?? profile.paths.db,

  // ---- Hermes engine ----
  /** The `hermes` CLI used to start a gateway for each extra bot. */
  hermesBin: process.env.HERMES_BIN ?? 'hermes',
  /** The primary bot's Hermes home and API server (an agent that already runs; never restarted by us). */
  hermesHome,
  hermesUrl: (process.env.HERMES_URL ?? 'http://127.0.0.1:8642').replace(/\/+$/, ''),
  hermesKey: process.env.HERMES_KEY ?? '',
  /** Where each extra bot's own Hermes home lives. Must be outside ~/.hermes so it is a separate tenant. */
  enginesDir: process.env.ENGINES_DIR ?? profile.paths.engines,
  /** Macro (macro.com) MCP server every bot gets, e.g. https://mcp-server.macro.com/mcp. Empty = off. */
  macroMcpUrl: process.env.MACRO_MCP_URL ?? '',
  /** The Hermes home that holds the one shared Macro sign-in (its mcp-tokens/ is linked into every bot's home). */
  macroAuthHome: process.env.MACRO_AUTH_HOME ?? profile.paths.macroAuth,
  enginePortBase: Number(process.env.ENGINE_PORT_BASE ?? 8650),
  /** URL the Hermes gateways use to reach this server's MCP endpoint. */
  mcpBaseUrl: (process.env.MCP_BASE_URL ?? `http://127.0.0.1:${process.env.PORT ?? 8787}`).replace(/\/+$/, ''),
  /** Firecrawl key for the bots' web_search / web_read tools. Empty = those tools are not offered. */
  firecrawlKey: (process.env.FIRECRAWL_API_KEY ?? '').trim(),
  /** Code Mode executor (codemode/ Worker): bots with Code Mode on run scripts there. Empty = Code Mode unavailable. */
  codemodeUrl: (process.env.CODEMODE_URL ?? '').replace(/\/+$/, ''),
  /** Shared secret for the executor, from CODEMODE_SECRET or the file CODEMODE_SECRET_FILE. */
  codemodeSecret: process.env.CODEMODE_SECRET || (process.env.CODEMODE_SECRET_FILE ? (() => { try { return fs.readFileSync(process.env.CODEMODE_SECRET_FILE!, 'utf8').trim(); } catch { return ''; } })() : ''),
  /** 9Router on the bots' computer (Settings > Models): its URL, dashboard password file, and the client key the bots use. Empty URL = not set up. */
  ninerouterUrl: (process.env.NINEROUTER_URL ?? '').replace(/\/+$/, ''),
  ninerouterPasswordFile: process.env.NINEROUTER_PASSWORD_FILE ?? '',
  ninerouterKeyFile: process.env.NINEROUTER_KEY_FILE ?? '',
  /**
   * Model connections to keep out of the bots' choices (comma lists), e.g. ones a live check found dead.
   * HIDDEN_PROVIDERS: Hermes provider ids, hidden from every Engine panel and from Subscriptions ('xai' hides Grok).
   * HIDDEN_HARNESSES: harness ids, hidden from the harness picker and refused when picked.
   */
  hiddenProviders: (process.env.HIDDEN_PROVIDERS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  hiddenHarnesses: (process.env.HIDDEN_HARNESSES ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  /** Extra MCP servers every managed bot gets, as a JSON object of Hermes `mcp_servers` entries (e.g. X's XMCP). */
  extraMcpServers: process.env.EXTRA_MCP_SERVERS ?? '',
  primaryBotName: process.env.PRIMARY_BOT_NAME ?? 'Doug',
  primaryBotLabel: process.env.PRIMARY_BOT_LABEL ?? 'Chief of Staff',

  // ---- the one shared computer ----
  /** The Orgo computer every bot works on (one screen each). Empty = legacy one-box-per-user mode is not supported. */
  orgoComputerId: process.env.ORGO_COMPUTER_ID || (computerProvider === 'local' ? 'local' : ''),
  /** This server runs on that computer, so shell commands run locally instead of through Orgo's API. */
  localBox: process.env.HQ_LOCAL === '1' || computerProvider === 'local',
  /** COMPUTER_PROVIDER=local: where the screens keep their VNC password and logs, and their size. */
  localScreensDir: process.env.LOCAL_SCREENS_DIR ?? profile.paths.localScreens,
  localScreenSize: /^\d+x\d+$/.test(process.env.LOCAL_SCREEN_SIZE ?? '') ? process.env.LOCAL_SCREEN_SIZE! : '1440x900',
  /**
   * DevTools URL of a Chrome that already runs on the default screen and belongs to the primary bot
   * (e.g. http://127.0.0.1:9333). When set, we never start or stop that screen's Chrome ourselves.
   */
  primaryCdpUrl: process.env.PRIMARY_CDP_URL ?? '',
  /** Bot and screen capacity. Orgo limits a Linux computer to four screens. */
  maxBots: computerProvider === 'local' ? configuredMaxBots : Math.min(configuredMaxBots, 4),
  /** The free open-weight model a bot of an account that does not own the computer starts on (see computer-owner.ts). */
  freeProvider: (process.env.FREE_PROVIDER ?? 'modal-deepseek').trim(),
  freeModel: (process.env.FREE_MODEL ?? 'deepseek-v4.1-flash').trim(),
  /** Comma-separated emails allowed to sign in; empty = anyone who can reach the app. */  /** RevOpt Admin: the Macro desktop frontend to embed beside the task catalog, if it is reachable. */
  macroTeamUrl: process.env.MACRO_TEAM_URL ?? process.env.VITE_MACRO_TEAM_URL ?? '',
  allowedEmails: (process.env.ALLOWED_EMAILS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
};
