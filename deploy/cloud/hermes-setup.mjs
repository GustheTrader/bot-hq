#!/usr/bin/env node
/**
 * Prepares the primary bot's Hermes home on the data volume for the optional `hermes` compose service
 * (`docker compose --profile hermes up`). Run by the cloud entrypoint before Bot HQ starts; safe to re-run.
 *
 *  - <home>/.env: turns Hermes' API server on (0.0.0.0:8642 inside its container) with a key kept in
 *    $DATA_DIR/secrets/hermes_api_key. Other lines (model keys added by hand) are kept.
 *  - <home>/config.yaml: adds or refreshes the `hq` MCP server (Bot HQ's tools, approvals included), the same
 *    entry scripts/add-hq-to-hermes.py writes on Zo: url <MCP_BASE_URL>/mcp/primary, bearer = the primary MCP token
 *    (HMAC of the session secret, see engine.ts mcpToken). Everything else in the file is left as it is.
 *
 * Bot HQ reads the same .env for the key (engine.ts primaryKey) because HERMES_HOME_PRIMARY = $DATA_DIR/hermes.
 *
 * The session secret and the Hermes home come from the server's own env.js, not from process.env alone: importing it
 * applies $DATA_DIR/config.json first (profile.ts), so a SESSION_SECRET or HERMES_HOME_PRIMARY set there is honoured
 * and the bearer token written here is exactly the server's mcpToken('primary').
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire('/app/server/package.json');
const YAML = require('yaml');

// The server's settings, resolved the way the server resolves them (environment, then config.json, then defaults).
const { env } = await import(process.env.BOTHQ_ENV_MODULE || '/app/server/dist/env.js');
const dataDir = env.dataDir || process.env.DATA_DIR || '/data';
const home = env.hermesHome;
const secrets = path.join(dataDir, 'secrets');
const mcpBase = (process.env.HERMES_MCP_BASE_URL || 'http://bothq:8797').replace(/\/+$/, '');

/** Made once, never overwritten, first writer wins; an EMPTY file (e.g. a failed write) is replaced, never used. */
function persistentSecret(name) {
  fs.mkdirSync(secrets, { recursive: true, mode: 0o700 });
  const file = path.join(secrets, name);
  const read = () => { try { return fs.readFileSync(file, 'utf8').trim(); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
  const have = read();
  if (have) return have;
  const value = crypto.randomBytes(32).toString('base64url');
  try { fs.writeFileSync(file, `${value}\n`, { mode: 0o600, flag: fs.existsSync(file) ? 'w' : 'wx' }); } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const won = read();   // another writer got there first
    if (won) return won;
    fs.writeFileSync(file, `${value}\n`, { mode: 0o600 });
  }
  return value;
}

const sessionSecret = env.sessionSecret;
if (!sessionSecret) throw new Error('the server has no session secret (an empty secrets/session_secret?): the MCP token would be forgeable');
const apiKey = persistentSecret('hermes_api_key');
const mcpToken = crypto.createHmac('sha256', sessionSecret).update('mcp:primary').digest('hex');

fs.mkdirSync(home, { recursive: true, mode: 0o700 });

// .env: ours are the API_SERVER_* lines; keep everything else.
const envFile = path.join(home, '.env');
const kept = (fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8').split('\n') : [])
  .filter((l) => l.trim() && !/^\s*API_SERVER_(ENABLED|KEY|PORT|HOST)\s*=/.test(l));
const ours = ['API_SERVER_ENABLED=true', `API_SERVER_KEY=${apiKey}`, 'API_SERVER_PORT=8642', 'API_SERVER_HOST=0.0.0.0'];
fs.writeFileSync(envFile, [...kept, ...ours].join('\n') + '\n', { mode: 0o600 });

// config.yaml: set mcp_servers.hq, keep comments and every other setting.
const cfgFile = path.join(home, 'config.yaml');
const doc = fs.existsSync(cfgFile) ? YAML.parseDocument(fs.readFileSync(cfgFile, 'utf8')) : new YAML.Document({});
if (doc.errors.length) throw new Error(`${cfgFile} is not valid YAML: ${doc.errors[0].message}`);
if (!YAML.isMap(doc.contents)) doc.contents = doc.createNode({});
const before = JSON.stringify({ ...doc.toJS(), mcp_servers: undefined });
doc.setIn(['mcp_servers', 'hq'], doc.createNode({
  url: `${mcpBase}/mcp/primary`,
  headers: { Authorization: `Bearer ${mcpToken}` },
  timeout: 1800,
  connect_timeout: 30,
}));
// Same safety check as add-hq-to-hermes.py: nothing but mcp_servers may change.
if (JSON.stringify({ ...doc.toJS(), mcp_servers: undefined }) !== before) throw new Error('refusing to write: other settings would change');
fs.writeFileSync(`${cfgFile}.tmp`, doc.toString(), { mode: 0o600 });
fs.renameSync(`${cfgFile}.tmp`, cfgFile);
console.log(`[hermes-setup] ${home}: API server on :8642, hq MCP server -> ${mcpBase}/mcp/primary`);
