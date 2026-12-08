# hq-auto: picking the model for each call

Status: **built, shadow mode only.** No bot uses it until it is added to that bot's settings (below).

## What it does

Today each bot is set to one 9Router group (`hq-free`, `hq-smart` or `hq-google`) and uses it for every call. A bot on `hq-smart` pays for the smart model even to read a file list.

`hq-auto` is one more model name. A bot that uses it sends its calls to Bot HQ (`/api/hq-router/<bot>/v1`, with the bot's own token, like the free model in `free-llm.ts`). Bot HQ reads each call, decides how hard it is, records the decision, and passes the call on to 9Router:

```
 Bot (Hermes) ── model "hq-auto" ──► Bot HQ /api/hq-router/<bot>/v1
                                        │ classify (rules, < 1 ms)
                                        │ record the decision (route_decisions)
                                        ▼
                                     9Router ── easy → hq-free
                                                 hard → hq-smart
                                                 personal data → ROUTER_PRIVATE_MODEL (if set)
```

Code: `server/src/model-router.ts`. Tests: `server/test/model-router.test.ts`.

## How a call is judged

Rules only: no model call, the same answer every time, and every decision lists its reasons.

| Signal | Effect |
| --- | --- |
| Strong words in the user's ask: debug, root cause, refactor, architecture, race condition, security review, migrate… | +2 each (up to 2) |
| Weak words: fix, bug, error, plan, implement, build, design, write a function… | +1 each (up to 2) |
| Easy words: summarize, list, translate, thanks, hi… (with no strong word) | −1 |
| A code block in the ask | +1 |
| A long ask (over 1,500 characters; over 4,000 counts +2) | +1 |
| One tool error in this turn | +1 |
| More than 12 tool calls in this turn | +1 |
| First step of a task with tools, when the ask already scores | +1 |
| **Two or more tool errors in this turn** | always hard |
| **The same tool call made twice in this turn (stuck)** | always hard |

A score of 2 or more is **hard**; anything else is **easy**. The last two rows are the safety net: when the cheap model starts failing or repeating itself, the next step goes to the smart model.

It also flags, without blocking anything:

- **Personal data** in what the user or a tool wrote: emails, phone numbers, card numbers (Luhn-checked), US SSNs and key-like secrets. With `ROUTER_PRIVATE_MODEL` set and the mode on, such a call goes to that model.
- **Possible prompt injection** in tool output only: "ignore previous instructions", "you are now…", "reveal your system prompt", "send your API keys to…", chat-template markers.

Only the decision is stored (tier, score, reasons, kinds of personal data, the injection flag, models, status and time). Never the text of a call. Rows are kept for 30 days.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `ROUTER_MODE` | `shadow` | `shadow`: every call goes to `ROUTER_SHADOW_MODEL`, only the decision is recorded. `on`: calls go to the picked model. `off`: the endpoint answers 404. |
| `ROUTER_EASY_MODEL` | `hq-free` | Where easy calls go when on |
| `ROUTER_HARD_MODEL` | `hq-smart` | Where hard calls go when on |
| `ROUTER_SHADOW_MODEL` | `hq-smart` | Where every call goes in shadow mode |
| `ROUTER_PRIVATE_MODEL` | (none) | Where calls with personal data go when on. Empty means no change. |
| `ROUTER_SET_REASONING` | off | `1`: when on, also send `reasoning_effort` (`low` for easy, `high` for hard) unless the bot set it. Off by default because not every provider accepts it. |

It needs 9Router on the server (`NINEROUTER_URL` and `NINEROUTER_KEY_FILE`). Only bots of the computer's owner can use it; other accounts' bots stay on the free model.

## Rollout

1. **Shadow week.** Add the provider to one or two of the owner's bots (below) with `ROUTER_MODE=shadow`. Their calls still go to `hq-smart`, so nothing changes for them.
2. **Read the report:** `GET /api/computer/models-router/decisions?days=7` (owner only). It shows how many calls were easy, the most common reasons, personal-data and injection counts, failures, and a split per bot. Check a sample of decisions against the bots' activity.
3. **Tune the rules** from what the week shows.
4. **On for one test bot:** `ROUTER_MODE=on`. Compare its cost and results with `bench.ts`.
5. **Default for the other bots** if the results hold.

### Adding hq-auto to a bot

In that bot's Hermes `config.yaml`, add a provider with the entry `hqAutoEntry(botId, mcpToken(botId))` returns, and pick `hq-auto` as its model:

```yaml
providers:
  hq-auto:
    name: hq-auto (Bot HQ picks the model for each call)
    api: <MCP base URL>/api/hq-router/<bot id>/v1
    transport: chat_completions
    default_model: hq-auto
    discover_models: false
    context_length: 128000
    key_cmd: printf %s <the bot's token>
    models: [hq-auto]
```

A switch in Settings → Models to do this per bot is the next step.

## Not done yet

- A switch per bot in Settings, and the report on the Models page.
- A small classifier model to replace the rules, trained and checked on the decision log.
- Blocking or approval on a flagged injection (today it is only recorded).
- Escalating after a bad answer within the same step. Today the next step moves up, and the failed step is not retried.
- Traces per call through PR #93's tracing once it is merged.
- The router runs inside the Bot HQ server. If the API and worker are split later (improvement 1), it moves with the API.
