# Agent37 as a sandbox provider for Bot HQ

Evaluation of [agent37.com](https://www.agent37.com/docs) as the box behind Bot HQ: the thing that runs `exec`, holds `/files`, and hosts a harness process per bot. Read 2026-12-01 from the docs dump (`llms-full.txt`, 873 KB) and **stood up live** — all results below are measured, not inferred.

- **Live test instance:** `wj49koftz0`, template `agent37-base`, image `ghcr.io/agent37-platform/base:2026.10.24a`, 4 vCPU / 8 GB / 12 GB disk, region `us`, `network: allow-all`, `auto_sleep: false`.
- **Key:** `AGENT37_API_KEY` is already in the Zo environment; `GET /v1/billing` returns balance $10, tier 1, 10-instance limit, 40 GB awake-memory cap, auto top-up on ($5 under $3).

---

## 0. TL;DR

1. **Agent37 fits the `box` seam, not the `computer` seam.** It is a container with `exec`, a file API, SSH, and persistent `/home/node`. It is **not** a screen: `agent37-base` serves only a ttyd shell on `7681`. Bot HQ's per-bot VNC viewer needs `agent37-ubuntu` with `"type": "vm"` (XFCE + Firefox on `6080`, plus Docker) or a custom noVNC image.
2. **Everything Bot HQ's server needs to survive was measured working:** HTTP through the edge, WebSocket echo, SSE, a child process spawned with its own `HOME`, a real model completion through the managed router, an ACP harness handshake, and a stop/start that re-ran the boot hook and lost nothing.
3. **No inbound networking problem, unlike Orgo.** Every port gets an HTTPS URL with no registration: `https://{id}-{port}.agent37.app`. This is materially better than Orgo, where the VM has no inbound hostname and services must dial out.
4. **There is no systemd.** Persistence is a `~/.agent37/hooks/post-restart.sh` hook the platform runs on every boot — the same role supervisord's `[program:bot-hq]` plays on Zo (`hq-app` on an Orgo install), and it survived a stop/start.
5. **Price: about $8.82/mo** for 4 vCPU / 8 GB, always on ($0.0011 vCPU-hr + $0.00096 GB-hr, 730 h), before disk. A full day of testing cost **$0.0007** in model spend.
6. **Biggest unknown left:** whether a *real* harness turn (Claude Code / Codex / dsh) completes. The ACP adapter boots, but that path needs a credential, and shipping Bot HQ's shared sign-ins to a third-party box is the user's call, not a technical question.

---

## 1. Measured results

| # | Test | Result |
|---|---|---|
| 1 | readiness after create | health 200 on first poll |
| 2 | token gate, no token | 401 |
| 3 | `X-Agent37-Key` at preview URL, no key | 401 (edge) |
| 4 | preview URL + key | 200 |
| 5 | bare instance URL `{id}.agent37.app` | **502 — by design**, `agent37-base` has no default port |
| 6 | SSE through public port | 12 frames in 10 s |
| 7 | SSE through preview URL | 12 frames in 10 s |
| 8 | WS echo through public port | round-trip clean (greeting + echo) |
| 9 | child spawn, `HOME` inherited | correct (`/home/node`), own pid |
| 10 | managed LLM completion | 200 in 782 ms |
| 11 | `opencode acp` initialize | clean: `loadSession`, MCP http+sse, image prompts |
| 12 | stop → start | running; hook re-ran; app dir + bun/opencode survived; health 200 |

---

## 2. API surface that matters

**Base URL** `https://api.agent37.com`. Two different credentials, don't mix them:

| Credential | Header | Does |
|---|---|---|
| workspace key `sk_live_…` | `Authorization: Bearer` | every `/v1` control call |
| workspace key `sk_live_…` (`AGENT37_API_KEY`) | `X-Agent37-Key` | data plane: `sandbox.agent37.app` exec and `{id}.agent37.app` instance URLs. Bot HQ sends it as both `X-Agent37-Key` and `Bearer` on exec and control calls; files API calls send only `X-Agent37-Key` |
| per-instance `AGENT37_MANAGED_TOKEN` | `X-Agent37-Key` / `Bearer` | managed services from inside the box (e.g. the model router); Bot HQ does not use it |

**Three URL shapes, all derivable from the id:**

- `https://{id}.agent37.app` → template `default_port`. **502 on `agent37-base`**, which has no default port.
- `https://{id}-{port}.agent37.app` → any port, requires `X-Agent37-Key`. Nothing to register.
- A declared **public port** → unauthenticated HTTPS, platform-managed hostname.

**Create** takes `resources {cpu, memory, disk}`, `auto_sleep`, `network`, `budget`, `public_ports[]`, `env{}`, `metadata{}`. The id is the DNS label, so no lookup step.

**Managed services** are injected into *any* image at create time — six documented variables, including `AGENT37_LLM_PROXY_URL` (`https://api.agent37.com/llm/v1`, OpenRouter **at cost, no markup**) and `AGENT37_COMPOSIO_MCP_URL`. This is the direct analogue of Bot HQ's Composio key, and it means a fresh box can call a model with no BYO key. Budget headroom defaults to **zero** — grant it at create (`credit_micros`) or the calls fail.

**Hooks:** `~/.agent37/hooks/post-restart.sh`, run on every boot. Persists on the volume.

---

## 3. Where it slots into Bot HQ

`server/src/box.ts` already branches `HQ_LOCAL=1` (local shell) vs Orgo. Agent37 is a third branch, not a fourth provider of screens:

```
box.ts:  local ─┬─> exec via node:child_process
                └─> orgo  ──> Orgo desktop API
                └─> agent37 ──> POST /v1/instances/{id}/exec   (same shape as Orgo's exec)
```

`POST /v1/instances/{id}/exec` takes `{command, user}` and accepts `user: "root"`. File read/write has a documented REST API (`PUT`/`GET /v1/files/content`), but it is served by the agent on a template such as `agent37-hermes`; `agent37-base` does not have it. So files go over `exec` as base64 on the base image (topping out near 380 KB by the 512 KB exec-output cap), and `AGENT37_FILES_API=1` switches `box.readFile` to the streaming endpoint on a template that has one. The `HQ_LOCAL` dichotomy becomes a provider interface with three implementations.

Two deployment shapes, different bets:

- **Shape A — Agent37 as the box only** (one instance per bot, or one shared). Bot HQ stays on this Zo. Costs one instance per bot, keeps secrets here, and every screen still needs the VM instance type. Cleanest fit for `box.ts`.
- **Shape B — Bot HQ itself inside one instance** (`HQ_LOCAL=1`, 8797 as a public port). Measured feasible: server persists, WS and SSE pass the edge, the hook restarts it, the token gate holds. But it ships `XAI_API_KEY`, `COMPOSIO_API_KEY`, `SESSION_SECRET` and the shared harness sign-ins to a third-party box. That is a trust decision, not an engineering one.

---

## 4. Gotchas worth writing down

- **`exec` does not source a login shell.** `bun` and `~/.npm-global/bin` are not on `PATH`; a `nohup bun …` fails with "No such file or directory" while `bun --version` works in an interactive shell. Every entrypoint and hook must use an absolute path or export `PATH` itself.
- **`pkill -f 'bun server.js'` kills its own caller** — the exec runs as `sh -c` and matches the pattern. Use `pkill -f '[b]un server.js'`.
- **Managed model names rotate.** `google/gemini-2.5-flash` is dead ("no provider serves this model anymore", 404 from OpenRouter). Use `model: "default"` or read `GET /llm/v1/models` at boot. Anything hardcoding an OpenRouter id will rot.
- **`/health` on a gateway template is answered by the platform edge** and never reaches the app. Bot HQ's `/api/health` is fine because the path differs.
- **`idle_timeout_seconds` defaults to 900** even with `auto_sleep: false`; confirm the semantics before promising an always-on box.
- **Bun's WebSocket client can't send custom headers**, so a WS through a key-auth preview URL needs a header-capable client or a signed URL. The public port avoids this.

---

## 5. Recommendation

Take Shape A, and gate it on one experiment: one instance, one real harness turn, a scoped credential. The seam is a ~40-line provider branch in `box.ts` reusing Orgo's exec/file shape, and the runtime evidence above says the environment won't be what breaks it.

Do **not** move Bot HQ's own server into an instance until the secret-handling question is settled — the technical half is already proven.

---

## 6. Wired and verified (2026-12-02)

`COMPUTER_PROVIDER=agent37` is live in the code: `server/src/agent37.ts` is the client, `box.ts` is the third branch, and `env.screens` is false so the screen paths refuse instead of 401ing through Orgo.

| Check | Result |
|---|---|
| `box.bash` against `wj49koftz0` | 445 ms, exit 0, runs as `node` with cwd `/home/node` |
| `box.writeFile` 3,600 bytes | landed on the volume, mode `600`, owner `node` |
| `box.readFile` | 218 ms, byte-exact round trip |
| missing file | `null`, not an error |
| non-zero exit | preserved (3) |
| `screenFor` on a headless box | `This box has no screens: COMPUTER_PROVIDER=agent37 gives bots a shell and a disk, not a desktop.` |
| `npm run typecheck` | clean (server + web + tests) |
| `npm test -w server` | 428 pass, 0 fail (this branch on the author's machine, Dec 2 2026, before merging `main`) |
| `npm run build` | clean |

Three defects were fixed on the way in, all caught by the new `test/agent37-box.test.ts`:

1. **Doubled `/v1`** — the lifecycle base was `https://api.agent37.com/v1` while the path builder already emitted `/v1/instances/{id}`, so every start/stop/get 404'd. The sandbox host takes the full path, the control plane does not.
2. **Wrong `exec` argument order** — `exec(id, {command, timeoutSec})` instead of `exec(id, command, opts)`, which would have posted a JSON object as the shell command.
3. **Empty `user`** — with `AGENT37_USER` unset the key is now omitted so Agent37 applies its own default (`node`) rather than sending `user: ""`.

`env.boxRoot` also replaced five hardcoded `/root/grokbot/...` paths (`harness.ts`, `routes-config.ts`, `workspace.ts`, `computer.ts`, `engine.ts`). Without it every bot's Library and Hermes home would have been written to `/root` on an Agent37 box — off the persistent volume, gone on the next stop.

Still open: one **real harness turn** (Claude Code / Codex / dsh) with a scoped credential. The ACP adapter boots and the box answers exec, so what is left is the sign-in decision, not the plumbing.

## 8. Which template (measured 2026-12-02)

The dashboard lists ten built-in templates and every one of them carries `Actions: Never` — nothing updates itself, a box moves only when `POST /v1/instances/{id}/update` names a new image. `agent37-base` is the only template still on the October build; the eight agent templates are all `2026.11.19a`.

What the choice actually changes for Bot HQ is the file path, not the shell. Both boxes were given the same 2 MB file and read back through `box.writeFile`/`box.readFile`:

| Template | File path | Write 2 MB | Read 2 MB | Round trip |
| --- | --- | --- | --- | --- |
| `agent37-base` (exec, base64) | `POST /exec` | 10,299 ms | 211 ms | **393,231 of 2,097,152 B — truncated** |
| `agent37-hermes` (`AGENT37_FILES_API=1`) | `PUT`/`GET /v1/files/content` | 450 ms | 251 ms | 2,097,152 B, identical, mode 600 |

So the exec path is not merely slow, it silently returns a partial file above ~384 KB — a bot reading a log or a data file would get a truncated copy with no error. `AGENT37_FILES_API=1` is therefore not an optimization on an agent template, it is a correctness requirement once anything big lands on the box.

Recommendation: run an **agent** template, not `agent37-base`. `agent37-hermes` is the cheapest one that also carries the files API plus headless Chromium, and it costs the same $9.34/month at 4 vCPU / 8 GB. Then set `AGENT37_FILES_API=1`. `agent37-base` is only the right choice for a box that is strictly a shell with small files.

Two costs of the agent images: they run their own gateway on `3737` (so the bare instance URL stops being a 502 and `/health` is answered by the platform edge, never the app), and they install a second agent runtime that Bot HQ does not use. Neither blocks the box seam, since `box.bash` still goes to `/exec` and Bot HQ's own listener moves to a named public port.
