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
| Skill packs ([SKILL-PACKS.md](SKILL-PACKS.md)) | `/home/workspace/Skills-packs` | `$DATA_DIR/workspace/Skills-packs` | `SKILLS_PACKS_DIR` |
| Data plane workspace root, catalog | `/home/workspace`, `.../Projects/dsh-envopt/bench/catalog.sqlite` | same under `$DATA_DIR/workspace` | `DATA_ROOTS`, `DATA_CATALOG` |
| Desk scripts (`server/box/`), their logs | `/opt/hq`, `/var/log/hq` | `$DATA_DIR/desk`, `$DATA_DIR/desk/logs` | |
| Primary bot's Hermes home | `~/.hermes` | `$DATA_DIR/hermes` | `HERMES_HOME_PRIMARY` |
| Generated secrets (0700) | `<repo>/data/secrets` (unused: secrets come from `.env`) | `$DATA_DIR/secrets` | |
| Supervised services' logs and state (see below) | `<repo>/data/services` | `$DATA_DIR/services` | |
| T3 Code install | `/root/.t3/runtime/versions` | `~/.t3/runtime/versions` | `T3_BIN` |
| `HOME` for child processes when the server has none | `/root` | the server user's home | |

The data folder and `secrets/` are created on start with mode 0700; the rest is created when first used.
The legacy literals live only in `profile.ts` (`ZO`), so `grep -rE '/root|/home/workspace|/opt/hq' server/src` finds
nothing else.

Not moved: the tools' own sign-ins (`~/.codex`, `~/.claude`, `~/.pi/agent`, `~/.gitconfig`, `~/.ssh`, `~/.config/gh`)
stay in the server user's home, as each CLI expects; a container that wants them on the data volume sets `HOME` (or
`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`) there. `/mnt/cloud` and `/mnt/pub` stay as data plane roots.

### Paths on the bots' computer

The Library, Chrome profiles and desk scripts are on the bots' computer. When that is a remote machine reached
through an API (`COMPUTER_PROVIDER=orgo` without `HQ_LOCAL=1`, or `agent37`), it knows nothing of this server's
`DATA_DIR`: the Library and profiles are under the box root (`env.boxRoot`: `/root/grokbot`, Agent37's persistent
volume `$AGENT37_HOME/grokbot`, or `BOX_ROOT`) and the desk stays at `/opt/hq`. Only when the computer is this
machine (`COMPUTER_PROVIDER=local` or `HQ_LOCAL=1`) and `DATA_DIR` is set do they follow `DATA_DIR`. Every caller
reads `env.onBox` (computed once by `profile.boxPaths`). Then `desk.ts` installs a `paths.json` beside the desk
scripts and `hqlib.py` reads it; in the default layout no `paths.json` is installed.

ACP harness turns (Codex, Claude Code, Pi) run on this server, not on the bots' computer. When this machine is the
bots' computer their working folders (`<files>/<botId>`, homes in `<files>/.homes`) are the bots' Library
(`env.onBox.files`). Otherwise they are on this server's disk: `$DATA_DIR/files` with `DATA_DIR`, else
`~/grokbot/files` in this server's own home.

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
- `COMPUTER_PROVIDER`: defaults to `local` (this machine), because Orgo needs a key. `orgo` or `agent37` must be
  chosen explicitly, and then still require `ORGO_API_KEY` or `AGENT37_API_KEY`. Any other value (in any case)
  stops the server, so a typo never runs the bots' commands on this machine by accident. Without `DATA_DIR` the
  value is read in any case too: `local`, `agent37`, anything else Orgo.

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

## Supervised services (SERVICES)

Bot HQ can run the apps it sits in front of (Build-flow, Home Service, Code Mode) and Redis as its own children,
start them with the server, restart them when they die or stop answering, and stop them with it
(`server/src/supervisor.ts`). **Off by default:** without `SERVICES` nothing is started or watched, so the Zo server,
where each app is its own Zo service reached by `BUILDFLOW_URL` / `HOMESERVICE_URL` / `CODEMODE_URL`, is unchanged.

`SERVICES` is a list (or an object keyed by name). In `config.json` it is plain JSON; in the environment it is the
same JSON as a string. A mistake in it stops the server with a message that says what is wrong.

The cloud image ships this as `deploy/cloud/config.cloud.json` and copies it to `/data/config.json` on first start
(Home Service runs under `tsx`: its `server.ts` imports `./server/*.js`, which plain `node` type stripping cannot
resolve to the `.ts` files). Shortened:

```json
{
  "MODE": "cloud",
  "SERVICES": [
    { "name": "redis", "label": "Redis", "health": { "redis": "redis:6379" } },
    { "name": "buildflow", "label": "Build-flow",
      "cmd": "node", "args": ["dist/server.js"], "cwd": "/app/buildflow/backend",
      "env": { "PORT": 3320, "REDIS_HOST": "redis", "REDIS_PORT": 6379, "STORAGE_PATH": "${DATA_DIR}/buildflow",
               "FRONTEND_DIST": "/app/buildflow/web", "FIELD_DIST": "/app/buildflow/field" },
      "envFiles": ["${DATA_DIR}/secrets/buildflow.env"],
      "health": { "http": "http://127.0.0.1:3320/health" },
      "exports": { "BUILDFLOW_URL": "http://127.0.0.1:3320" } },
    { "name": "homeservice", "label": "Home Service", "cmd": "/app/homeservice/node_modules/.bin/tsx", "args": ["server.ts"],
      "cwd": "/app/homeservice",
      "envFiles": ["${DATA_DIR}/secrets/homeservice.env"], "env": { "PORT": 3410 },
      "health": { "http": "http://127.0.0.1:3410/" }, "exports": { "HOMESERVICE_URL": "http://127.0.0.1:3410" } },
    { "name": "codemode", "label": "Code Mode", "cmd": "/app/codemode/node_modules/.bin/wrangler",
      "args": ["dev", "--ip", "127.0.0.1", "--port", "8792"], "cwd": "/app/codemode",
      "env": { "WRANGLER_SEND_METRICS": "false" },
      "health": { "http": "http://127.0.0.1:8792/health" }, "exports": { "CODEMODE_URL": "http://127.0.0.1:8792" } }
  ]
}
```

Local mode, where Bot HQ starts Redis itself:

```json
{ "name": "redis", "label": "Redis", "cmd": "redis-server",
  "args": ["--port", "6390", "--bind", "127.0.0.1", "--dir", "${DATA_DIR}/redis", "--save", "60 1"],
  "health": { "redis": "127.0.0.1:6390" } }
```

| Key | Meaning |
| --- | --- |
| `name` | Lowercase id: a letter, then up to 31 of `a-z0-9_-` (so at most 32 characters, never a leading digit, `-` or `_`). Unique. Its log is `$DATA_DIR/services/<name>.log`. |
| `label` | Shown in GnoesisWork → All work. Default: the name. |
| `cmd`, `args`, `cwd` | What to run. Without `cmd` the service is **watched only** (something else runs it, e.g. Redis in its own compose container). |
| `env` | The child's environment. It starts from `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `TZ`, `NODE_ENV`, `TMPDIR`, `SHELL` only, so none of Bot HQ's own secrets reach it; `"inheritEnv": true` passes Bot HQ's whole environment instead. |
| `envFiles` | dotenv files read at every start (keys for the child, kept out of `config.json`); `env` wins over them. |
| `health` | Exactly one of `http` (URL, any 2xx), `tcp` (`host:port` accepts a connection) or `redis` (`host:port` answers `PING` with `+PONG`, or `-NOAUTH` when a password is set). Optional: `everyMs` (5000), `timeoutMs` (3000), `failures` (3), `startupMs` (60000). |
| `exports` | Variables Bot HQ reads to reach the service (`BUILDFLOW_URL`, `HOMESERVICE_URL`, `CODEMODE_URL`). Set when the profile loads, only where not already set; a variable set to empty on purpose (`BUILDFLOW_URL=` turns Build-flow off) counts as set. |
| `stopGraceMs` | Time between SIGTERM and SIGKILL when stopping (5000). Also kept in `state.json`, so the watchdog and the next start give a leftover the same time. On SIGTERM Bot HQ waits at least 15 s, and 5 s past the longest `stopGraceMs`, before it exits regardless. |
| `enabled` | `false` keeps an entry in the file without running it. |

`${NAME}` in any string is taken from the environment (after `config.json` is applied), e.g. `${DATA_DIR}`; an unset
name is an error, never an empty string. A relative `DATA_DIR` is made absolute first, so a child never resolves it
from its own `cwd`.

What the supervisor does:

- **Start:** each managed service in its own process group, stdout and stderr to `$DATA_DIR/services/<name>.log`
  (5 MB, then it becomes `<name>.log.1`; one older file is kept). Without a health check a service counts as up once
  it runs; with one it is `starting` until the first healthy answer and is restarted if none comes within `startupMs`.
- **Restart:** an exit is seen at once and the service starts again after 1 s; quick crashes in a row wait 2, 4, 8 s,
  up to 30 s, and a run of a minute or more starts the count again. `failures` health checks in a row kill the group
  and restart it the same way. A killed child is back within 10 s (measured: Redis 1.7 s, Code Mode under
  `wrangler dev` 3.5 s, from `kill -9` to healthy).
- **Stop:** SIGTERM to the whole group, SIGKILL after `stopGraceMs`, so `npm`, `tsx` or `wrangler` grandchildren never
  outlive it. Bot HQ stops every child this way on SIGTERM and SIGINT before it exits.
- **If Bot HQ is killed** (`kill -9`, OOM), Node has no parent-death signal, so two things clean up: a small watchdog
  process (`node -e`, one per server) notices its parent is gone within a second and stops the groups listed in
  `state.json`; and the next start stops any group still listed there before starting new ones. A group is only ever
  stopped when its leader has the pid **and the start time** recorded (`/proc/<pid>/stat`), so a reused pid is never
  hit. In a container, `init: true` (tini) reaps as well.
- **State:** in memory and in `$DATA_DIR/services/state.json` (0600): pid, start time, starts, restarts, last exit
  code or signal, last restart reason, health. A second Bot HQ on the same data folder, while the first is running,
  does not start the services (it would collide on their ports); nor does an extra server with
  `GROKBOT_NO_SCHEDULER=1`.

Where to see it:

- **GnoesisWork → All work**, section **Services** (the computer's owner only): each service up / starting / unhealthy /
  restarting / down, uptime, restarts and the reason for the last one, a Restart button for the ones Bot HQ runs,
  and the latest restarts and failures. It updates on the server's `services` event.
- `GET /api/services`: the same as JSON, owner only (403 for anyone else, including team members in the owner's
  workspace). `POST /api/services/<name>/restart` restarts one, owner only; it answers once the old process is
  stopped (up to its `stopGraceMs`). A restart asked for while a health restart is still stopping the service waits
  for that stop and then starts it once.
- `GET /api/health/services` (public, names and states only, never error text, LC-04): `200 {"ok":true,...}` when every service is up
  or none are supervised, `503` otherwise. For a container health check or a monitor.

## Running with a data folder

    npm run build -w server
    cd server && DATA_DIR=/srv/bothq node dist/index.js

`npm start -w server` also loads `../.env` (Node refuses to start when that file is missing).
`scripts/auto-deploy.mjs` keeps its state in `$DATA_DIR/deploy` when it runs with the same `DATA_DIR`.

The computer's owner can read the resolved profile (no secrets) at `GET /api/computer/profile`: `paths` are the
paths in use (environment overrides applied), `defaults` the profile's own, `onComputer` those on the bots' computer.
