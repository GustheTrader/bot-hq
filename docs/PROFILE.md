# Runtime profile

One server, two ways to run it. The runtime profile (`server/src/profile.ts`) decides the mode and where everything
the server keeps lives. It loads before anything else reads the environment.

| Setting | Values | Default | What it does |
| --- | --- | --- | --- |
| `MODE` | `local`, `cloud` | `cloud` | Local install or hosted workspace. Anything else refuses to start. Zo is today's cloud workspace. |
| `DATA_DIR` | a folder | unset | The one data folder. Unset = the legacy (Zo) layout, exactly as before the profile existed. Relative paths are taken from the working directory; use an absolute one with auto-deploy, which refuses a relative one. |
| `CONFIG_FILE` | a JSON file | `$DATA_DIR/config.json` | Settings file. When named it must exist; `$DATA_DIR/config.json` is optional. |

## Where settings come from

First one wins:

1. the environment (including `.env` through `node --env-file`). An empty value (a blank `KEY=` line) counts as
   not set, so the config file's value for that name still applies;
2. the config file;
3. the defaults.

The config file holds one JSON object whose keys are the environment variables' names, in any case:

```json
{ "mode": "cloud", "PORT": 8797, "BUILDFLOW_URL": "http://127.0.0.1:3320", "DEV_LOGIN": false,
  "EXTRA_MCP_SERVERS": { "xmcp": { "url": "http://127.0.0.1:9000/mcp" } } }
```

On start the profile copies each value into the environment for every name that is not already set there, so every
part of the server (and anything it starts) sees it like an environment variable. Strings are kept as they are,
numbers become their text, `true`/`false` become `1`/`0`, objects and arrays become JSON, `null` is skipped.
`DATA_DIR` and `CONFIG_FILE` cannot be set from the file. A file that is not valid JSON, is not one object, names a
setting twice or uses a key that is not a variable name stops the server with a message that names the file.

Keys can sit in the file, but a key file (`NAME_FILE`, see `.env.example`) keeps them out of a file people copy around.

## Layout

| What | Legacy (DATA_DIR unset) | With DATA_DIR | Override |
| --- | --- | --- | --- |
| Database | `<repo>/data/grokbot.db` | `$DATA_DIR/grokbot.db` | `DB_PATH` |
| Managed bots' Hermes homes | `<repo>/data/engines` | `$DATA_DIR/engines` | `ENGINES_DIR` |
| Shared Macro sign-in | `<repo>/data/macro-auth` | `$DATA_DIR/macro-auth` | `MACRO_AUTH_HOME` |
| Auto-deploy state, activity file | `<repo>/data/deploy` | `$DATA_DIR/deploy` | |
| Model keys saved in Settings | `<repo>/data/provider-keys.json` | `$DATA_DIR/provider-keys.json` | `PROVIDER_KEYS_FILE` |
| GitHub backups | beside the database | `$DATA_DIR/github-backups` | `GITHUB_BACKUP_DIR` |
| Bots' Library (`<botId>/`), ACP harness homes (`.homes/`) | `/root/grokbot/files` | `$DATA_DIR/files` | `BH_HOME_ROOT` (homes) |
| Chrome profiles | `/root/grokbot/profiles` | `$DATA_DIR/profiles` | |
| Local screens (VNC password, pids, logs) | `/root/grokbot/local-screens` | `$DATA_DIR/local-screens` | `LOCAL_SCREENS_DIR` |
| Workspace | `/home/workspace` | `$DATA_DIR/workspace` | |
| New projects and clones | `/home/workspace/Projects` | `$DATA_DIR/workspace/Projects` | `WORKSPACE_PROJECTS_DIR` |
| Folders Code may open | `/home/workspace` | `$DATA_DIR/workspace` | `CODE_ROOTS` |
| Skills (Zo, Anthropic) | `/home/workspace/Skills`, `.../Skills-anthropic/skills` | same under `$DATA_DIR/workspace` | `SKILLS_ZO_DIR`, `SKILLS_ANTHROPIC_DIR` |
| Data plane workspace root, catalog | `/home/workspace`, `.../Projects/dsh-envopt/bench/catalog.sqlite` | same under `$DATA_DIR/workspace` | `DATA_ROOTS`, `DATA_CATALOG` |
| Desk scripts (`server/box/`), their logs | `/opt/hq`, `/var/log/hq` | `$DATA_DIR/desk`, `$DATA_DIR/desk/logs` | |
| Primary bot's Hermes home | `~/.hermes` | `$DATA_DIR/hermes` | `HERMES_HOME_PRIMARY` |
| Generated secrets (0700) | `<repo>/data/secrets` (unused: secrets come from `.env`) | `$DATA_DIR/secrets` | |
| Service supervisor logs and state (reserved, LC-03) | `<repo>/data/services` | `$DATA_DIR/services` | |
| T3 Code install | `/root/.t3/runtime/versions` | `~/.t3/runtime/versions` | `T3_BIN` |
| `HOME` for child processes when the server has none | `/root` | the server user's home | |

The data folder and `secrets/` are created on start with mode 0700; the rest is created when first used.
The legacy literals live only in `profile.ts` (`ZO`), so `grep -rE '/root|/home/workspace|/opt/hq' server/src` finds
nothing else.

Not moved: the tools' own sign-ins (`~/.codex`, `~/.claude`, `~/.pi/agent`, `~/.gitconfig`, `~/.ssh`, `~/.config/gh`)
stay in the server user's home, as each CLI expects; a container that wants them on the data volume sets `HOME` (or
`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`) there. `/mnt/cloud` and `/mnt/pub` stay as data plane roots.

### Paths on the bots' computer

The Library, Chrome profiles and desk scripts are on the bots' computer. With `COMPUTER_PROVIDER=orgo` (and no
`HQ_LOCAL=1`) that is a remote Orgo machine reached through its API, which knows nothing of this server's `DATA_DIR`,
so these stay `/root/grokbot/files`, `/root/grokbot/profiles` and `/opt/hq` there. Only when the computer is this
machine (`COMPUTER_PROVIDER=local` or `HQ_LOCAL=1`) do they follow `DATA_DIR` (`profile.boxPaths(env.localBox)`).
Then `desk.ts` installs a `paths.json` beside the desk scripts and `hqlib.py` reads it; in the default layout no
`paths.json` is installed.

ACP harness turns (Codex, Claude Code, Pi) run on this server, not on the bots' computer, so their working folders
(`<files>/<botId>`, homes in `<files>/.homes`) always follow this server's profile: `$DATA_DIR/files` with
`DATA_DIR`, even when the bots' computer is a remote Orgo machine.

## What changes with DATA_DIR

With `DATA_DIR` unset the server behaves exactly as before: `XAI_API_KEY`, `COMPOSIO_API_KEY` and `SESSION_SECRET`
are required, `COMPUTER_PROVIDER` defaults to `orgo` (which requires `ORGO_API_KEY`). With `DATA_DIR` set the server
starts with nothing else:

- `SESSION_SECRET`: when not given, made once and kept in `$DATA_DIR/secrets/session_secret` (0600), so sign-ins and
  the bots' MCP tokens survive restarts. Deleting the file signs everyone out and re-keys the bots. The file is
  written whole or not at all, so servers starting together agree on one secret; an empty file stops the server.
  The `.env.example` placeholder (`change-me-to-a-long-random-string`) is publicly known and is ignored here.
- `XAI_API_KEY`, `COMPOSIO_API_KEY`: optional (also as `NAME_FILE`). Without xAI, `x_search` answers that it is not
  set up and voice uses OpenAI when `OPENAI_API_KEY` is set. Without Composio, connected apps, Google sign-in and
  event routines answer "Connected apps are not set up on this server: COMPOSIO_API_KEY is missing."
- `COMPUTER_PROVIDER`: defaults to `local` (this machine), because Orgo needs a key. `orgo` must be chosen
  explicitly, and then still requires `ORGO_API_KEY`. Any value other than `local` or `orgo` (in any case) stops
  the server, so a typo never runs the bots' commands on this machine by accident.

## Moving an existing install

Turning on `DATA_DIR` moves nothing. When the bots' computer is this machine, the Library and Chrome profiles are
read from `$DATA_DIR/files` and `$DATA_DIR/profiles` from then on, so move the old folders there once (with the
server stopped):

    mv /root/grokbot/files    "$DATA_DIR/files"
    mv /root/grokbot/profiles "$DATA_DIR/profiles"

The server warns at start while one of these two old folders is still there and the new one does not exist yet.
The database and the other `<repo>/data` entries in the table above move the same way, but nothing warns about
them: move them too, or point `DB_PATH` and the rest at them.

`scripts/sign-in-link.sh` reads `DATA_DIR` from the environment or `.env` and then uses
`$DATA_DIR/secrets/session_secret` unless `.env` sets a real `SESSION_SECRET`.

## Running with a data folder

    npm run build -w server
    cd server && DATA_DIR=/srv/bothq node dist/index.js

`npm start -w server` also loads `../.env` (Node refuses to start when that file is missing).
`scripts/auto-deploy.mjs` keeps its state in `$DATA_DIR/deploy` when it runs with the same `DATA_DIR`.

The computer's owner can read the resolved profile (no secrets) at `GET /api/computer/profile`: `paths` are the
paths in use (environment overrides applied), `defaults` the profile's own, `onComputer` those on the bots' computer.
