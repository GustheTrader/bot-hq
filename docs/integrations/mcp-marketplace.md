# MCP marketplace: Zapier, outside servers, and our own

Plan for the MCP marketplace: what Zapier's MCP gives us, how outside MCP servers get into Bot HQ safely, and how we serve our own data over MCP. Researched 2026-12-07. Nothing here is built yet.

## What Bot HQ has today

- `/mcp/<botId>` (server/src/mcp.ts): Bot HQ's own tools for each bot's engine, over streamable HTTP, with a bearer token made from the bot id. Composio's tools ride along in the same list.
- Macro (server/src/macro.ts) is the pattern for an outside MCP server. Bot HQ holds the credential and passes Macro's tools through `/mcp/<botId>`. Reads go straight through. Anything that changes or sends something waits for the user's approval card, unless they chose "Always allow" for that tool.
- `EXTRA_MCP_SERVERS` (env.ts): raw Hermes `mcp_servers` entries every managed bot gets. Any key in there sits in the bot's own config, which the bot can read.
- Skill library and skill packs: the same "library, turn on per agent" shape a marketplace needs.

## Zapier MCP

Source: Zapier's docs (docs.zapier.com/mcp), read 2026-12-07.

- **One endpoint:** `https://mcp.zapier.com/api/v1/connect`, streamable HTTP only (no SSE).
- **Auth, two ways:** OAuth from a listed client, or a connection token for our own code (`Authorization: Bearer <token>`). The token is long-lived and tied to one Zapier MCP server.
- **Each user gets their own server.** Their app connections (Gmail, Slack, HubSpot, ...) live in their Zapier account, and Zapier handles those OAuth logins.
- **Two modes:**
  - **Agentic (the default):** 16 fixed meta-tools. The agent finds actions, turns them on and runs them: `discover_zapier_actions`, `enable_zapier_action`, `execute_zapier_read_action`, `execute_zapier_write_action`, and others.
  - **Managed:** each chosen action is its own tool, with field values we can lock. Predictable, and better for approvals.
- **Cost:** each successful tool call uses 1 task from the Zapier plan. Calls are free until January 5, 2027. Failed calls are free. There's no separate MCP bill.
- **Size:** about 9,000 apps and 30,000+ actions.
- **For our users' own Zapier:** Zapier offers an MCP embed widget (each user gets their own server URL, which we store) and White Label (limited access; we pay per task; users never see Zapier billing).
- **App catalog API:** the Partner API (`GET https://api.zapier.com/v2/apps`, plus actions and fields) can list apps for our marketplace page. It needs Partner API approval and is rate limited.

**How it fits:** treat Zapier like Macro. The user pastes their Zapier connection token in Settings, or later signs in through the embed. Bot HQ stores it server-side and serves Zapier's tools through `/mcp/<botId>`:
- `execute_zapier_read_action` passes straight through.
- `execute_zapier_write_action` and `enable_zapier_action` wait for the approval card.

The token never goes into a bot's config: a bot can run commands, so anything in its config can be read out. That's the same reason the free model goes through Bot HQ. Managed mode fits better than agentic mode: one tool per action gives a clear approval card ("Send Slack message to #sales: ...") and a fixed list.

## Marketplace: where servers come from

1. **Curated first:** Zapier (thousands of apps through one server), Composio (already in), Macro (already in), and a short list of official remote servers (GitHub, Linear, Notion, Stripe, Cloudflare and others) that support OAuth and streamable HTTP.
2. **The official MCP Registry** (`registry.modelcontextprotocol.io`) as the source to browse:
   - It's a metadata catalog (`server.json`: name, how to connect, auth), meant for marketplaces like ours to pull from.
   - Its names are reverse-DNS with a verified namespace, but being listed says nothing about safety.
   - We sync it on a schedule, show only remote servers, and the owner approves each one before anyone can turn it on.
3. **Turn on per agent**, the way Settings → Skills already works.

## Rules for any outside MCP server

These follow the MCP spec's security guidance and common practice:

- **Credentials stay in Bot HQ.** Per user, encrypted at rest, sent only on the call to that server. Never in a bot's files or prompt.
- **Approval by tool, not by server:**
  - Read tools may be set to "Always allow".
  - Tools that write, send or spend ask every time, unless the user allows that one tool.
  - Unknown or new tools ask.
- **Pin tool definitions.** Hash each tool's full definition when the owner approves the server. If a definition changes later (a "rug pull"), turn that tool off until it's approved again.
- **Tool output is untrusted.** It's data, not instructions. The hq-auto router already flags prompt-injection text in tool results (`looksLikeInjection`); outside tools are where that flag matters most.
- **Log every call:** who, which bot, which tool, its arguments (secrets removed), the result status and the approval. The audit log being built for agent telemetry is where this goes.
- **Keep the tool list small.** Every tool's schema costs context on every turn. Zapier's agentic mode and Code Mode both help, because the agent finds tools when it needs them instead of carrying hundreds.
- **Remote servers only, over HTTPS.** No local stdio servers from the marketplace: those run code on the computer.

## Our own MCP servers, with our data

Bot HQ already serves its tools to its own engines. The next step is serving our data to outside clients (Claude, ChatGPT, Cursor, a customer's agent) and to our bots in a cleaner shape.

**What to serve first, read-only:**
- Conversations and call records (search, get one, recent).
- Tasks and board items.
- Team memory (Hindsight).
- Research Lab results.

Later, a product's own data: for example the Build-flow or Home Service records, each as its own server with its own scopes.

**How to build it:**
1. **Shape tools as tasks, not tables.** `search_calls(query, since)`, `get_task(id)`, `list_open_tasks(owner)`, not `run_sql`. Few tools, clear names, descriptions that say when to use each one.
2. **Use resources for things to read** (a call record, a document) and tools for questions and actions. Paginate, and return small structured results (`structuredContent` plus a short text summary).
3. **Scope by user, always.** The token decides whose rows are visible, as `/mcp/<botId>` does now. A team member sees what their role allows.
4. **Outside clients use OAuth 2.1.** The MCP server is a resource server: it publishes Protected Resource Metadata and checks each token's audience and scopes (`read`, then `write` later). Bot HQ's Google sign-in issues the tokens.
5. **TypeScript SDK on Hono**, mounted next to `/mcp`, stateless streamable HTTP, so it scales and restarts like the rest of the server.
6. **Writes come later,** behind the same approval cards, and every write is logged.
7. **List it:** a public server can go into the MCP Registry under our namespace, so other marketplaces find it.

## Proposed tickets

| Ticket | What | Needs |
| --- | --- | --- |
| MCP-01 | Zapier in Settings → Connections: connection token stored per user, tools served through `/mcp/<botId>`, approvals on write tools | A Zapier account and token to test with |
| MCP-02 | Generic outside-server proxy (Macro's pattern made general): OAuth or token, pinned tool definitions, per-tool approval, call log | — |
| MCP-03 | Marketplace page: curated servers plus Zapier, turned on per agent | MCP-01, MCP-02 |
| MCP-04 | Registry sync: browse `registry.modelcontextprotocol.io`, owner approves before use | MCP-02 |
| MCP-05 | Bot HQ data server for outside clients: read-only conversations, calls, tasks and memory, with OAuth 2.1 | — |
| MCP-06 | Zapier embed or White Label, so each user brings their own Zapier inside Bot HQ | Zapier admin; White Label needs Zapier's approval |
| MCP-07 | Zapier Partner API for the app catalog on the marketplace page | Partner API approval |

## Sources

- Zapier MCP: https://zapier.com/mcp, https://docs.zapier.com/mcp/overview/how-connections-work, https://docs.zapier.com/mcp/overview/how-tools-work, https://docs.zapier.com/mcp/overview/usage, https://docs.zapier.com/mcp/embed/getting-started, https://docs.zapier.com/white-label/getting-started, https://docs.zapier.com/powered-by-zapier/api-reference/apps/get-apps-v2
- MCP security best practices: https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices
- MCP Registry: https://modelcontextprotocol.io/registry/about
