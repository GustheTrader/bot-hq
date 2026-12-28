# Deploying

Where the server keeps its data, and how one folder (`DATA_DIR`) and a `config.json` replace the Zo paths, is in
[PROFILE.md](PROFILE.md). Zo runs without `DATA_DIR`, so everything below uses the repository's `data/` folder there.

The server on the Zo computer serves the web app too, and a Cloudflare Tunnel gives it its public address
(`https://hq.<your domain>`, [CLOUDFLARE.md](CLOUDFLARE.md)). It is kept on `main` by
`scripts/auto-deploy.mjs`, run there as the process service `bothq-deploy`. It needs a git checkout of this
repository that can fetch; an installed copy without one is not covered.

Every 3 minutes it fetches `main`. When `main` has moved it:

1. pulls (fast-forward only) and, if package files changed, runs `npm install`;
2. builds the server and web app into `dist.next`, beside the running build;
3. waits until no bot is working or queued and no backup is running (there is no time limit);
4. swaps the builds, restarts `bot-hq`, and checks health.

If the build fails, nothing changes. If the new build does not come up healthy, the previous one is put back.
Either way that commit is not tried again; the next commit on `main` is.

It never resets or discards anything. With local commits, edited tracked files or another branch checked out, it
reports `blocked` and waits for a person.

Last result: `data/deploy/state.json` (`$DATA_DIR/deploy/state.json` when the script runs with `DATA_DIR`). Log: the service's log. A rollback restores the build, not the database, so
database changes must stay readable by the previous build.

With supervised services (`SERVICES`, see [PROFILE.md](PROFILE.md#supervised-services-services)), restarting `bot-hq`
restarts them too: on SIGTERM the server stops each child (SIGTERM to its process group, SIGKILL after its grace,
5 s by default) and starts them again with the new build, so Build-flow, Home Service and Code Mode are down for the
few seconds of the restart. Under supervisord keep `stopwaitsecs` above the longest grace (the default 10 s is
enough). On Zo today `SERVICES` is unset, each app stays its own Zo service, and a deploy restarts only `bot-hq`.

To retry a commit that failed, remove `failed` from that same `state.json` (`$DATA_DIR/deploy/state.json` with
`DATA_DIR`, which must then be an absolute path, the same one the server uses).
To pause automatic deploys, stop the `bothq-deploy` service. One manual check:

    node scripts/auto-deploy.mjs --once

## Code tab tools (T3 Code, OpenCode, herdr)

Each tool runs on the Zo computer on a loopback port and is shown in the Code tab from its own subdomain, which
Bot HQ routes (`server/src/code-apps.ts`). Only the owner of the bots' computer can open them: they run commands there.

On Zo (already set up 2026-11-29):

| Tool | Service | Port |
| --- | --- | --- |
| T3 Code | T3's own background service (`t3 serve`) | 3090 |
| OpenCode | `code-opencode` (`opencode web`) | 4096 |
| herdr | `code-herdr` (ttyd 1.7.7 running herdr 0.9.5, both in `/opt/code-tools`) | 7681 |

To turn it on:

1. Pick a domain you own, e.g. `example.com`, and attach these names to the `bot-hq` Zo service as custom domains
   (Zo settings, Services, bot-hq), adding the DNS records Zo asks for: `hq.example.com`, `t3.example.com`,
   `opencode.example.com`, `herdr.example.com`. With `CODE_HOST_PREFIX` (step 2), the tool names carry the prefix:
   attach `vv-t3.example.com`, `vv-opencode.example.com`, `vv-herdr.example.com` instead.
2. In Bot HQ's `.env` on Zo: `CODE_DOMAIN=example.com` (optional `CODE_APPS=t3=http://127.0.0.1:3090,...` to
   change ports; optional `CODE_HOST_PREFIX=vv-` when several computers share one domain, which makes the names
   `vv-t3.example.com`, `vv-opencode.example.com` and so on). Then restart `bot-hq` (the auto-deploy restarts it only when `main` moves, so an edited `.env`
   is not picked up by itself).
3. Open Bot HQ at `https://hq.example.com`. The tools keep their sign-in in browser storage, which browsers allow
   inside a page only when it is on the same site, so from another address the Code tab says so and
   offers a new tab instead. If you sign in with Google there, set `APP_URL` to that address too.

RaceWise and QS.terminal (Racing & Markets in the sidebar) work the same way at `racewise.example.com` and
`qs.example.com` (with `CODE_HOST_PREFIX=vv-`, `vv-racewise.example.com` and `vv-qs.example.com`); point both names at
Bot HQ too. If `CODE_APPS` is set it replaces the default list, so add `racewise=http://127.0.0.1:3430` and
`qs=http://127.0.0.1:8010` to it. On Zo, `racewise-web` serves RaceWise's built site on 127.0.0.1:3430
and `qs-terminal` runs on 127.0.0.1:8010. QS.terminal asks for its own key (`QS_API_TOKEN`) before any order or change.
Keep that key set: without it, anyone let into the page could trade.

T3 pairs each browser once: Bot HQ issues a two-minute pairing token with T3's own CLI the first time a browser
opens it. The pairs show in T3's connections list as "Bot HQ".
