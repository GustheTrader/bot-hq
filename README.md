<p align="center">
  <img src="assets/readme-banner.svg" alt="Bot HQ. Your team. Their own computers." width="100%">
</p>

<p align="center">
  A team of AI agents you chat with, each with its own screen on one cloud computer.<br>
  <a href="https://github.com/NousResearch/hermes-agent">Hermes Agent</a> runs the bots, <a href="https://orgo.ai">Orgo</a> gives them screens, <a href="https://composio.dev">Composio</a> connects their apps, and <a href="https://x.ai">xAI</a> gives them a voice and research on X.
</p>

<p align="center">
  <a href="#what-you-get">What you get</a> ·
  <a href="#how-it-fits-together">How it works</a> ·
  <a href="#install-on-the-computer">Install</a> ·
  <a href="#run-it-locally">Run locally</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="#status-and-limits">Limits</a>
</p>

<p align="center">
  <img alt="Node 22 or newer" src="https://img.shields.io/badge/node-%E2%89%A522-3c873a">
  <img alt="MIT license" src="https://img.shields.io/badge/license-MIT-1c1c1c">
  <img alt="Status: experimental" src="https://img.shields.io/badge/status-experimental-fd690f">
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/chat-dark.png">
    <img src="assets/screenshots/chat-light.png" alt="A chat with a bot. The bot's steps are listed while it works, its screen is live in the side panel, and the Engine panel shows its model." width="100%">
  </picture>
</p>

---

Give a bot a job, connect the apps it needs, and follow its work in chat. Each bot has a name, a look, its own memory, and a screen you can watch or take over. Bots can message each other, run recurring tasks, and talk with you over voice.

The interface is modeled on Grok Bot. Underneath, every bot is a Hermes agent, so it can run on the model subscriptions you already pay for (Claude, ChatGPT, Grok and others) or on API keys.

## What you get

| | |
|---|---|
| **Chat that shows the work** | While a bot works you see what it is doing right now, how long it has been at it, and each step it took. Finished turns fold into a "Worked for 2m 10s · 7 steps" chip you can open. |
| **A screen per bot** | Every bot has its own desktop on the shared computer. Watch it live in the side panel, open it full size, or take control with your own mouse and keyboard. |
| **Your existing Hermes agent, kept as it is** | The first bot is the Hermes agent already running on the computer. Its messaging channels, skills and memory keep working; the app only calls its API. |
| **Connected apps with approvals** | Bots ask for the app they need and you connect it through Composio. Actions that write (send, post, delete) wait for your OK on a card in the chat. |
| **Model and subscription per bot** | Pick the provider and model in the bot's Engine panel, or sign in to a subscription on the bot's own screen. |
| **Voice** | Talk to a bot with xAI's realtime voice modes. Real work is handed to the same bot, with the same memory and tools. |
| **Research on X** | Every bot has an `x_search` tool, backed by xAI. |
| **Routines, tasks and a Library** | Recurring jobs on a schedule, a task list per bot, and a place where bots save the files they make. |

<table>
  <tr>
    <td width="50%"><img src="assets/screenshots/viewer.png" alt="The full-size viewer showing a bot's Chrome window, live."></td>
    <td width="50%"><img src="assets/screenshots/home-screen.jpg" alt="A bot's home screen: clock, the bot's name and role, and its apps."></td>
  </tr>
  <tr>
    <td align="center"><sub>Watching a bot's screen live</sub></td>
    <td align="center"><sub>Each screen is dressed as that bot's own computer</sub></td>
  </tr>
</table>

<sub>The chat screenshot at the top uses the sample data built into the dev server (add <code>?fixtures</code> to the URL). The two above are from a running install.</sub>

## How it fits together

```mermaid
flowchart LR
  B["Browser<br/>chat · viewer · voice"] -- "HTTP + SSE" --> S["Bot HQ server<br/>Node · Hono · SQLite"]
  B -- "WebSocket (VNC)" --> S
  S -- "POST /v1/responses" --> H1["Hermes gateway<br/>first bot (already running)"]
  S -- "POST /v1/responses" --> H2["Hermes gateway<br/>one per extra bot"]
  H1 -- "MCP /mcp/primary" --> S
  H2 -- "MCP /mcp/&lt;bot&gt;" --> S
  S --> O["Orgo computer<br/>one screen per bot"]
  S --> C["Composio<br/>connected apps"]
  S --> X["xAI<br/>voice · X search"]
```

- **One computer, one screen per bot.** All bots live on a single Orgo Linux computer. The first bot uses the computer's main screen; each further bot gets an Orgo screen of its own. Orgo allows four screens per computer, so four bots.
- **The first bot is the Hermes agent that already runs on that computer.** The app talks to its gateway and never restarts it. It changes its files in one case: saving or removing a model key under Settings → Subscriptions writes that key's lines into its `.env` and the Cheaper Inference entries into its `config.yaml`, keeping a one-time copy of each file as it was.
- **Every other bot gets its own Hermes home and gateway**, started by the app. Each has its own model, sign-in, memory, browser profile and files.
- **The app's tools reach Hermes over MCP.** The server exposes `/mcp/<bot>`. Each agent gets connected apps, `x_search`, tasks, routines, the Library, and messages to other bots.
- **Screens are dressed to look like the bot's own computer**: a light desktop with a dock, and a home screen with the bot's name and apps as Chrome's new tab page.

More detail is in the [architecture guide](docs/ARCHITECTURE.md).

### How this relates to Hermes Bot Mode

Hermes Desktop has its own Bot Mode. Bot HQ uses the same Hermes engine but does **not** use Bot Mode: it has its own bot layer on top of the gateway's HTTP API.

| | Bot HQ | Hermes Bot Mode |
|---|---|---|
| A bot is | A separate Hermes home (the first bot is the default profile) | A Hermes profile |
| Gateways | One per extra bot | One, serving every profile |
| Transport | HTTP, `/v1/responses` | JSON-RPC over WebSocket |
| Routines | The app's own scheduler | Hermes cron jobs |
| Bot to bot | The app's `send_to_bot` tool | Hermes' `message_agent` tool |

So bots made here do not show up in Hermes Desktop's Bots tab, and bots made there do not show up here.

## Install on the computer

The app is meant to run on the same Orgo computer as Hermes.

1. On your machine: `npm ci && scripts/pack.sh hq-app.tgz`. Copy `hq-app.tgz` and `scripts/install-on-computer.sh` to the computer.
2. In Orgo, create a public URL for port `8787` on that computer.
3. On the computer, as root:

   ```bash
   PUBLIC_URL=https://<name>.orgo.dev ORGO_COMPUTER_ID=<uuid> ALLOWED_EMAILS=you@example.com \
   KEYS_FILE=/root/keys.txt PRIMARY_CDP_URL=http://127.0.0.1:9333 \
     bash install-on-computer.sh hq-app.tgz
   ```

   `KEYS_FILE` holds `XAI_API_KEY=` and `COMPOSIO_API_KEY=` lines (and `ORGO_API_KEY=` if Hermes' own `.env` has none); it is deleted after the first install. `PRIMARY_CDP_URL` is only for a main agent that already has its own Chrome. The script installs to `/opt/hq`, adds one supervisor program (`hq-app`), and leaves Hermes alone. Running it again with a newer `hq-app.tgz` upgrades the app and keeps its settings and data.
4. Give the main agent the app's tools: `python3 /opt/hq/app/scripts/add-hq-to-hermes.py`. It adds one `mcp_servers.hq` entry to Hermes' `config.yaml`, keeps a dated copy of the file, and Hermes picks the change up without a restart. `--remove` takes it out again.
5. Open the public URL and sign in with Google. If Google sign-in is not set up yet, `bash /opt/hq/app/scripts/sign-in-link.sh you@example.com` on the computer prints a one-time sign-in link.

<details>
<summary><b>Remove everything</b></summary>

On the computer:

```bash
python3 /opt/hq/hq-screen.py undress 99                      # main screen back to how it was (99 = its X display)
python3 /opt/hq/app/scripts/add-hq-to-hermes.py --remove     # take the tools out of Hermes
supervisorctl stop hq-app && supervisorctl remove hq-app
rm -rf /etc/supervisor/conf.d/hq-app.conf /opt/hq /var/log/hq /root/grokbot /etc/opt/chrome/policies/managed/hq.json
```

Then delete the public URL in Orgo. Screens of the other bots are released when you delete those bots in the app.

</details>

## Run it locally

You need **Node.js 22 or newer** and a Hermes gateway with its API server on (`API_SERVER_KEY` in `~/.hermes/.env`).

```bash
git clone https://github.com/nickvasilescu/bot-hq.git
cd bot-hq
npm ci
cp .env.example .env      # fill in the keys; comments in the file explain each one
npm run dev -w server     # API on :8787
npm run dev -w web        # app on :5173
```

With `HQ_LOCAL=0` the server reaches the computer through the Orgo API instead of running commands on it, which is enough for development. `DEV_LOGIN=1` enables the email-only sign-in form; never set it on a public address.

`npm run build && npm start` serves the built app from the API port.

The keys you need:

| Key | Used for |
|---|---|
| `ORGO_API_KEY`, `ORGO_COMPUTER_ID` | The computer and its screens |
| `COMPOSIO_API_KEY` | Connected apps |
| `XAI_API_KEY` | Voice and `x_search` |
| `SESSION_SECRET` | Sign-in sessions and the tokens agents use to reach `/mcp` |

## Models and subscriptions

Open a bot's details panel, **Engine**. Pick a provider and model there. **Sign in to a subscription** opens a terminal on the bot's screen running Hermes' own sign-in for that provider (for example Claude Pro/Max), so you finish it in the viewer and the bot uses that subscription from then on. Check your provider's terms before running an agent on a consumer subscription.

## Development

```bash
npm run typecheck       # server and web
npm run build
node tests/e2e.mjs https://<your-url>    # needs DEV_LOGIN=1, or E2E_SESSION=<session cookie>
```

The e2e suite creates a temporary bot (with its own Hermes gateway and screen), exercises chat, the browser on its screen, the live viewer, connected apps, voice sessions and settings, then deletes it. It calls real providers.

```text
server/src/         API, Hermes adapter (agent/loop.ts), engines (engine.ts), MCP endpoint (mcp.ts), screens (computer.ts)
server/box/         what runs on the computer to dress a screen (desktop, dock, home screen, Chrome)
web/src/            chat, bot settings, app connections, computer viewer, voice
scripts/            pack, install, Hermes config helper, sign-in link
tests/              Playwright end-to-end test
docs/               architecture; the Orgo and xAI/Composio guides predate the Hermes engine
```

## Status and limits

- Experimental, no security audit. Bots share one computer and can reach each other's files there.
- Approval cards cover Composio write actions. What a bot does through its browser or shell is not gated, and Hermes' own "risky command" prompts are not shown in the app yet.
- Four bots at most, because of Orgo's four-screen limit.
- The app shows the name "GnoesisBots", but some identifiers still say "Grokbot" (package names, the database file, the session cookie, browser storage keys).
- The screen look is an original implementation inspired by OrgoAI/bops; no code or assets from that repository are used.

## Heir-finder swarm

Claims Desk can prepare **UNVERIFIED** heir and estate-representative findings for a person to review. It does not contact anyone, file a claim, or change `CASE_STATUS`, `HEIR_STATUS`, or `CONTACT_STATUS`. Those columns stay on the imported case until a person reviews the card. Marking the card Done approves the proposal and still does not overwrite the case row.

Bot HQ is the default **dispatch** runtime (`HEIR_SWARM_RUNTIME=bothq`). A coordinator team (lead, workers, and a human observer) fans one case out to each worker. Dispatch uses the same gates as the rest of the app: at most 4 subagents per parent, `GROK_MAX_OPEN_PER_BOT` (default 3), and `GROK_MAX_JOBS_PER_DAY` (default 50) on a rolling 24 hours. If `GROK_INTEGRATION_BOT_IDS` is set, only those bots receive jobs. Workers report back with `send_to_bot`. The observer is not dispatched. Cards are filed on the board's `review` stage. A bot cannot move one to Done.

The persistent coordinator and worker **model** is DeepSeek on Ollama Cloud, not xAI. Grok in an interactive coding session is only for writing this software. The OpenAI-compatible adapter defaults to `https://ollama.com/v1`, the key in `OLLAMA_API_KEY`, and `deepseek-v4.1-flash:1214`. `deepseek-v4.1-flash` and `deepseek-v4.1-flash:1017` are the same family. `deepseek-v4-pro:0813` is an optional higher-quality Ollama Cloud model when `HEIR_LLM_MODEL` names it. Another provider requires `HEIR_LLM_ALLOW_NON_OLLAMA=1` and is not the default. For the computer owner, Bot HQ defaults every harness that can call Ollama to this provider and model. Other accounts keep the free Hermes model, and they get ACP Ollama defaults only after saving their own Ollama Cloud key.

Cloudroom is the alternate dispatch adapter for later (`HEIR_SWARM_RUNTIME=cloudroom`). It is a good fit for isolated ACP sessions (`pi`, `codex`, `claude-code`, or `acp-grok` when that harness is already on the core). The client opens one coordinator session and a child session per case, then closes or sleeps them. Startup parallelism follows Cloudroom's own limit of half the CPUs; further sessions stay queued. Point it at an existing core with `CLOUDROOM_CORE_URL` and `CLOUDROOM_TOKEN`. This repo does not change Cloudroom config, accounts, or services. The Zo `cloudroom-agent` account is not given a Grok home here.

```bash
npm run heir-swarm -w server
```

With no extra env, that reads `server/fixtures/heir-swarm` and writes a new private store at `data/heir-swarm/proposals.sqlite` (gitignored). `HEIR_SWARM_INPUT` may be a CSV directory, a `.csv` file, a SQLite file, or a DuckDB file (`duckdb` on `PATH` for that last one). Do not point it at a live database or the bulk SCO file.

| Env | Purpose |
|---|---|
| `HEIR_SWARM_RUNTIME` | `bothq` (default) or `cloudroom` |
| `HEIR_SWARM_INPUT` | Case batch. Default: `server/fixtures/heir-swarm` |
| `HEIR_SWARM_OUTPUT` | New proposal store. Default: `data/heir-swarm/proposals.sqlite` |
| `HEIR_SWARM_CONCURRENCY` | Requested parallel workers. Bot HQ still applies the caps below |
| `OLLAMA_API_KEY` | Ollama Cloud key. Read from the environment, never printed or committed |
| `OLLAMA_BASE_URL` | Default `https://ollama.com/v1` |
| `HEIR_LLM_MODEL` | Default `deepseek-v4.1-flash:1214`. Optional: `deepseek-v4-pro:0813`. Also available: `deepseek-v4.1-flash`, `deepseek-v4.1-flash:1017` |
| `GROK_MAX_OPEN_PER_BOT` | Open Grok-bridge jobs per worker when dispatch is Bot HQ. Default 3 |
| `GROK_MAX_JOBS_PER_DAY` | Accepted jobs in a rolling 24 hours. Default 50 |
| `GROK_INTEGRATION_BOT_IDS` | When set, the only bots that may take jobs |
| `CLOUDROOM_CORE_URL` | Existing Cloudroom core, only for the `cloudroom` runtime |
| `CLOUDROOM_TOKEN` | Bearer token for that core. Never printed |
| `CLOUDROOM_HARNESS` | `pi` (default), `codex`, `claude-code`, or `acp-grok` |
| `HEIR_SEARCH_MIN_INTERVAL_MS` | Public search pause. Default 2000. Zero does not disable it |

The client calls `POST /v1/sessions`, `POST /v1/sessions/:id/children`, `POST /v1/sessions/:id/prompt`, `GET /v1/sessions/:id`, `POST /v1/sessions/:id/close`, and `POST /v1/sessions/:id/sleep`. Confirm those paths against the core you already run before sending it a token.

Safety limits, enforced in code:

- No email, SMS, calls, or mail. A public clue copied from a source is a note, not an instruction to use it.
- No claim filing and no claim portals.
- No paid people-search and no data purchases.
- No scraping behind a login or a captcha, no bulk fetch of `ucpi.sco.ca.gov`. A property id already on the case is copied as evidence and not fetched. Public search obeys `robots.txt` and a rate limit.
- Case and person data stay in the private store. Nothing is published to the public landing site.
- Tests use the small fixtures and mocked model, search, and runtimes. They do not download the SCO bulk file.

Proposed people, links, evidence, and review-log rows are stored in `proposed_updates` with `VERIFICATION=UNVERIFIED`, with the working-copy columns in the JSON payload. Imported `cases`, `people`, `links`, `evidence`, and `review_log` rows cannot be updated or deleted. Repeat findings are deduped. A relationship that disagrees with the file is a conflict for a person, not a silent overwrite. `audit_log` records the run.

## License and credits

Project code is available under the [MIT license](LICENSE). The bot artwork and some icons come from Grok Bot's design and remain the property of their owners, as do third-party app logos; the MIT license does not cover them. See [third-party notices](THIRD_PARTY_NOTICES.md).

Continued from [grokbot-clone](https://github.com/nickvasilescu/grokbot-clone). Built with [Hermes Agent](https://github.com/NousResearch/hermes-agent), [Orgo](https://orgo.ai), [Composio](https://composio.dev), and [xAI](https://x.ai). This is an independent project, unaffiliated with xAI, Cursor/Anysphere or Nous Research.

## Code and Work

**Work** opens the existing Bot HQ task list. **Code** opens the T3 Code workspace, where T3 handles coding sessions and sign-in.

Run T3 Code as a separate service on Zo and use an authenticated HTTPS workspace address reachable from the browser. Set `VITE_T3_WORKSPACE_URL` in the environment that builds the Bot HQ web app (on Zo, the server's own). Use the workspace address without a query, fragment, or pairing code. Rebuild the frontend after setting it. Until configured, the Code view shows that the workspace is awaiting setup.

See the [T3 Code project](https://github.com/pingdotgg/t3code) for installation and provider setup.
