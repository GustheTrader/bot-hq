# Bot HQ — Team chat (Zulip)

Bot HQ keeps each team's roster (Bots + people, see [TEAMS.md](TEAMS.md)). Zulip, self-hosted, is where the team
talks. The Teams page shows a team's Zulip channel in a **Team chat** tab; people never sign in to Zulip separately.

## How it maps

| Bot HQ | Zulip |
|---|---|
| a team (`bots` row, `kind='team'`) | a channel (same name; a suffix from the team id if the name is taken or archived) |
| a Bot on the team | a Zulip bot account owned by the service account (`<name>-<id>-bot@…`) |
| a person with an email (`humans`, workspace users) | a Zulip user with a random password; they sign in through Bot HQ |
| the person signed in to Bot HQ | signed in to Zulip with a 60-second HS256 JWT for their email |

Links live in the `zulip_links` table. Sync runs when a team is created, when its roster changes, and when someone
opens the Team chat tab, and for every team a deleted person was on. It takes off a team's channel any account
Bot HQ made (for any team) that is not on that team's roster; accounts made in Zulip itself are never taken off.
A person whose Zulip account was deactivated stays deactivated and is left out.

## Messages

- **Zulip → Bot HQ:** the server holds one long-poll on Zulip's event queue as the service account (subscribed to
  every team channel). A person's message is added to the team's chat here and goes through `dispatchRoomMessage`,
  so lead / @mention / observer rules are the same as in Bot HQ. Zulip mentions (`@**Name**`) become `@Name`.
- **Bot HQ → Zulip:** a Bot's team post (`post_to_group` → `postToRoom`) is posted by that Bot's own Zulip account,
  in the topic the last person used (default `team chat`). Someone typing in Bot HQ's team chat is posted by the
  service account as `**Name:** text`.
- The service account's own posts and every bot account's posts are ignored when they come back. Zulip hides real
  addresses by default (`sender_email` is a stand-in like `user10@host`), so the service account is matched by id.

## Settings (server `.env`)

`ZULIP_URL`, `ZULIP_EMAIL`, `ZULIP_API_KEY` or `ZULIP_API_KEY_FILE`, `ZULIP_JWT_KEY` or `ZULIP_JWT_KEY_FILE`.
All four are needed; otherwise team chat is off and nothing changes.

## The Zulip server

- Official `docker-zulip` (Compose) on its own box; Zulip, Postgres, Redis, RabbitMQ and memcached as containers.
- No ports are published. A `cloudflared` container (locally managed tunnel) carries the public hostname to a small
  `caddy` container (`edge`), which proxies to Zulip and swaps Zulip's `X-Frame-Options: DENY` for
  `Content-Security-Policy: frame-ancestors 'self' https://<Bot HQ host>`.
- `LOADBALANCER_IPS` = the Docker networks, so Zulip trusts `X-Forwarded-*` only from the proxies.
- `SETTING_JWT_AUTH_KEYS` = `{"": {"key": get_secret("jwt_auth_key"), "algorithms": ["HS256"]}}` (`""` = the root
  organization), with the `zulip__jwt_auth_key` Compose secret.
- The service account is a Zulip *user* (not a bot: Zulip refuses bot creation from bot accounts), organization
  administrator, `can_create_users`, no usable password.

## Embedding

The frame only works when Bot HQ and Zulip share a site (e.g. `hq.example.dev` and `chat.example.dev`): Zulip's
cookies are `SameSite=Lax`. On another address (the `vercel.app` one) the tab offers **Open in new tab** instead.

## Still open

- Outgoing email for Zulip (invites, password resets, missed-message emails).
- Nightly `pg_dump` of the Zulip database to R2.
- People without a Bot HQ account can't sign in to Zulip until outgoing email works.
