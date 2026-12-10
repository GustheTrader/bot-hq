# Traces and audit

Status: **shipped 2026-12-03 in Bot HQ (server and Settings → Activity log) and the A2UI agent.** arbbot and sportspipeline (on the herb Zo server) have no agent or LLM code yet, so their part is written into their design docs and gets built with their first agent: arbbot `docs/GATEWAY_HANDOFF.md` (the execution bot is traced; the live recorder deliberately is not) and sportspipeline `docs/DESIGN.md` (its runs table is the audit log, with one span per pipeline stage).

## The decision

| Question | Answer | Why |
|---|---|---|
| Which project first | **Bot HQ** | Every agent already runs through it: Hermes bots, the Codex / Claude Code / Pi / OpenCode harnesses, subagents (hidden child bots), Grok Bot jobs, routines and bot-to-bot messages. Instrumenting `agent/loop.ts` and `mcp.ts` covers all of them at once. A2UI, arbbot and sportspipeline join next, using the same conventions |
| How we instrument | **OpenTelemetry**, with the GenAI semantic conventions (`gen_ai.*`) | It's the vendor-neutral standard, with SDKs for Node, Rust and Python. Every app emits the same span shape, and switching backends only changes config |
| Where traces go | **Arize Phoenix, self-hosted on the Zo box** (open source), with **Langfuse** as a config-only swap | Bot HQ runs on the herb Zo server, which has no Docker. Self-hosted Langfuse needs Docker for Postgres, ClickHouse, Redis and MinIO; Phoenix is one Python process storing to SQLite and accepts OTLP directly, so traces never leave the box. Spans carry both naming schemes, Langfuse's (`langfuse.*`) and OpenInference's (`session.id`, `input.value`, `output.value`, `openinference.span.kind`), so either backend shows sessions, inputs and outputs. Move to Langfuse (better cost tracking, evals and prompt management) by setting `LANGFUSE_*` instead, on a host with Docker or Langfuse Cloud. Grafana Tempo was ruled out: it has no view for LLM traces |
| Audit | **Inside the app**, in `grokbot.db` (`audit_log`) | An audit record must not depend on an outside service being up. It's always on, retained for 365 days by default, and each row carries the trace id |

Traces answer "what happened inside this run and why was it slow or wrong". The audit log answers "who did what, when, and was it allowed". They are kept separate on purpose.

## What is recorded

**Spans** (only when a destination is configured):

```text
invoke_agent <bot>            one per turn; session = the conversation (hq-<bot>-g<generation>)
 ├─ execute_tool <name>       one per tool call, Hermes' own tools and the app's alike
 │    events: approval.requested / approval.decision
 └─ ...
   └─ invoke_agent <other bot>  send_to_bot and subagents continue the same trace (W3C traceparent on the queue)
```

Turn attributes: `gen_ai.agent.id/name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.input_tokens/output_tokens` (when the engine reports them), `gen_ai.conversation.id`, plus `bothq.harness`, `bothq.trigger` (user / routine / bot / grok / system), `bothq.depth`, `bothq.parent_bot.id`, `bothq.grok.job_id`, `bothq.turn.outcome`, `bothq.turn.steps`. Input and output text is included unless `TELEMETRY_CONTENT=0`. Secret-looking keys and values (tokens, API keys, passwords, JWTs) are always masked.

**Audit rows** (always): `turn.start`, `turn.end`, `tool.call`, `tool.blocked`, `approval.request`, `approval.decision`, `harness.permission`, `bot.message`, `subagent.create`, `subagent.delete`, `grok.job` (each status change). Each row has the actor (`user`, `bot:<id>`, `harness:<id>`, `grok`, `system`), the target, the outcome and a redacted detail.

Read it in **Settings → Activity log**, where you can filter by bot and kind, expand details and page back through older rows. Each row has a **Trace** link when `TELEMETRY_TRACE_URL` is set. The API behind the page is `GET /api/audit?botId=&action=tool&before=<id>&limit=100`; it requires sign-in and returns only your own bots' rows.

**Not covered.** Hermes' individual model calls happen inside Hermes, so a turn shows its total usage but not each LLM request. When Hermes gets OTLP export, point it at the same endpoint and its spans will nest by trace id.

## Running Phoenix (the Zo box)

Installed 2026-12-03 in `/opt/phoenix-venv` (`arize-phoenix` 22.1.0) and tested: a Bot HQ-shaped trace posted to it comes back with its parent and child spans. It still has to be registered as a supervised service (a one-time step that needs your approval). Use a process service, not a web one, so it stays on localhost:

- entrypoint `/opt/phoenix-venv/bin/phoenix serve`, workdir `/home/workspace/Services/phoenix`
- env `PHOENIX_HOST=127.0.0.1`, `PHOENIX_PORT=6006`, `PHOENIX_GRPC_PORT=4319` (4317 is taken by peerline), `PHOENIX_WORKING_DIR=/home/workspace/Services/phoenix`, `PHOENIX_TELEMETRY_ENABLED=false`

Then add these to Bot HQ's `.env` (and the A2UI agent's) and restart:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:6006
TELEMETRY_TRACE_URL=<where you open Phoenix>/projects/default/traces   # optional: the Activity log's Trace links
```

The UI is on `127.0.0.1:6006`. To open it from outside, use a private (signed-in) Zo service, never a public one, because traces contain conversation text.

## Running Langfuse instead

On a box with Docker (it needs about 4 GB of RAM for Postgres, ClickHouse, Redis and MinIO):

```bash
git clone --depth 1 https://github.com/langfuse/langfuse.git /opt/langfuse
cd /opt/langfuse
# Edit docker-compose.yml: change every line marked "# CHANGEME" (secrets, passwords).
docker compose up -d
```

Open `http://<box>:3000`, create an organization and a project, copy its API keys into `.env` (`LANGFUSE_HOST`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`), and restart Bot HQ. The log shows `[telemetry] tracing on`. Keep port 3000 on loopback or behind the existing reverse proxy and its sign-in, because traces contain conversation text.

## Adding another app

Every app uses the same three rules, so its traces line up with Bot HQ's in one place (Phoenix project or Langfuse project):

1. **Use OpenTelemetry with OTLP export.** Never call a vendor SDK directly. Set `OTEL_SERVICE_NAME` to the app's name (`a2ui-agent`, `arbbot`, `sportspipeline`).
2. **Use the same span names and attributes.** Name agent runs `invoke_agent <name>`, tool calls `execute_tool <tool>`, and model calls `chat <model>`, and use the `gen_ai.*` attributes above. Set `langfuse.session.id` to whatever the app calls a conversation or run.
3. **Pass `traceparent` along.** When Bot HQ calls an app over HTTP, or an app hands work to a bot, send the W3C `traceparent` header. The receiving side then continues the same trace.

| App | Library | Endpoint |
|---|---|---|
| A2UI agent (Rust), **done** | `opentelemetry` 0.33, `opentelemetry-otlp` (HTTP/protobuf), `tracing-opentelemetry`: `agents/a2ui-durable/src/telemetry.rs` | It reads the same env vars as Bot HQ. Its session id is the agent's durable session id. Spans: `renderer.connect`, `renderer.message` › `execute_tool <function>` › `paper_order.place`. Market ticks open no span |
| arbbot, sportspipeline (Python), **planned, see their docs** | `opentelemetry-sdk`, `opentelemetry-exporter-otlp-proto-http`; for OpenAI/Anthropic SDK calls, `openllmetry` (`traceloop-sdk`) instruments them automatically | Same |

Once there are three or more apps, run one **OpenTelemetry Collector** on the box. Apps send to `127.0.0.1:4318` with no keys, the collector holds the Langfuse credentials, and it can also forward to Tempo or Phoenix later.

## Where the code is

- `server/src/lib/telemetry.ts`: exporter setup, span helpers, redaction, the audit table, `audit()` and `listAudit()`
- `server/src/agent/loop.ts`: turn and tool spans, trace propagation on `send_to_bot`, approval audit
- `server/src/mcp.ts`: blocked calls, Code Mode inner calls, and calls from the engine's other sessions
- `server/src/harness.ts`: harness permission requests
- `server/src/agent/subagents.ts`, `server/src/grok-db.ts`, `server/src/routes-grok.ts`: subagents and Grok jobs
- `server/src/routes-audit.ts`: `GET /api/audit`
- `web/src/components/config/AuditSection.tsx`: Settings → Activity log
- `agents/a2ui-durable/src/telemetry.rs` and the spans in `agents/a2ui-durable/src/agent.rs`
- Tests: `server/test/telemetry.test.ts`, `server/test/telemetry-export.test.ts` (with a fake Langfuse: path, auth, one trace across bots, secrets masked)
