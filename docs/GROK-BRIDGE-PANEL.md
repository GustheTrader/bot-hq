# Grok Bot bridge panel

A read-only view of what the Grok Bot bridge actually recorded, for the person who owns the bridge.

- **In the app:** Settings → **Grok Bot bridge**.
- **API:** `GET /api/grok-panel/transcript` (session cookie required).
- **Code:** `server/src/routes-grok-panel.ts`, `web/src/components/config/GrokPanelSection.tsx`.

## Access

The panel is for the account named by `GROK_INTEGRATION_USER_ID`, and only that account: a workspace member's session carries the owner's id in `id`, so the check uses `actorId` (the person who signed in) rather than `id`.

- No session → `401`.
- A signed-in account that is not the bridge owner → `403`, and the response contains no job titles, briefs or source refs.
- `GROK_INTEGRATION_USER_ID` unset (bridge not configured) → `404`, so an empty panel never looks like a quiet bridge.

## What it shows

| Section | Source | Notes |
| --- | --- | --- |
| Jobs | `grok_jobs` | title, status, step count, duration, brief (cut at 4,000 characters), final reply, end reason |
| Callbacks | `grok_outbox` | event, delivery status, attempts, delivered/dead timestamps, message excerpt (600 characters) |
| Messages | `rows` where `from.id = 'grok-bot'` | messages the bridge appended to the bot's thread, newest first |
| Requests | `grok_audit` | method, route, status, reason, masked client address |

## What it does not show, and says so

- **No per-step trace.** A job records `steps` (a counter) and `last_step` (one label). There is no per-step log, per-step timing, token count or cost, because the bridge does not write one.
- **Messages are not job-linked.** Rows appended by the bridge carry the sender but not the job id, so the panel lists them in time order. `grok_jobs.question_seq` links only the question card of a `needs_input` job.
- **Callback text is an excerpt** of what was delivered, and delivery is at least once, so a receiver may see a duplicate task id (`jobId:event:outboxId`).

The API returns these statements in `limitations` so any client shows the same caveats.

## Security

- Read-only: the route runs `SELECT` statements only. It never writes, never calls a webhook, and never reads `.env`, `GROK_INTEGRATION_KEY_SHA256` or any bearer token.
- Client addresses are reduced before they leave the server (`203.0.113.9` → `203.0.x.x`); no full address is in the payload.
- Briefs and replies can contain client data, which is why the panel is owner-only rather than team-wide.
- No new listener is opened. The bridge's own listener is controlled by `GROK_BRIDGE_HOST` (default `127.0.0.1`) and `GROK_BRIDGE_PORT`, and is off when that port is unset.

## Reaching it from Zen (Tailscale laptop)

Nothing here requires exposing the bridge or changing network configuration.

1. **As it is today.** Open Bot HQ in Zen's browser over the tailnet however you already do, sign in, then Settings → Grok Bot bridge. The panel rides the app's existing session auth.
2. **A dedicated address, if wanted later.** `tailscale serve` on this box can publish the app's own port to the tailnet only (no Funnel, nothing public): `tailscale serve --bg --tcp 8443 tcp://127.0.0.1:8797`, then open `http://modal.taila95594.ts.net:8443/` on Zen. `--tcp` is a raw TCP forward, not TLS, so the address is `http://` on the port named in the command; for `https://` use Tailscale's HTTPS proxy (`tailscale serve --bg --https=443 http://127.0.0.1:8797`, which needs a certificate for the tailnet name). Session auth still applies and the tailnet ACL still limits who can connect. Any of these changes tailnet serving, so it is a separate decision — the panel does not need it.
3. **A standalone page on Zen, if wanted later.** A static viewer that calls `/api/grok-panel/transcript` with the same session cookie. Same auth, same owner-only rule, nothing new exposed.

Hosting the viewer *on Zen* does not work today, and this is measured rather than assumed: this box runs `tailscaled` in userspace mode (no kernel route to `100.x`; only the SOCKS5 proxy on `127.0.0.1:1055` reaches the tailnet) and publishes inbound only through `tailscale serve`. Zen can therefore reach this box through a serve mapping, but this box cannot reach a service on Zen except over the SOCKS proxy, and Zen's only known service (the read-only Neo4j gateway on port 7700) accepted a TCP connection and answered nothing when checked. A Zen-hosted viewer would need a new ingest endpoint on his laptop for no security gain.

## Follow-up (not implemented): a real trace

Record, then show, what is missing. This needs one small, additive, reversible migration (a nullable column) plus a JSON tag on new rows; existing rows stay `NULL`.

1. When the bridge appends a row, tag the body with `{ source: 'grok-bot', jobId }`. The panel can then group messages per job instead of one list.
2. Keep a capped step log per job — `[{ tool, ms, status }]`, last 50 — in a nullable `steps_log` column: `ALTER TABLE grok_jobs ADD COLUMN steps_log TEXT`, which is the migration mentioned above.
3. Record per-step durations and, if a token count is available from the engine, that too; otherwise say it is unavailable rather than estimating.

Until that lands, the panel's `limitations` text stays as it is: the bridge is a job log with callbacks, not a trace.
