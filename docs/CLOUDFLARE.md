# Cloudflare

Bot HQ uses Cloudflare for its public address and for some AI tools.

## The address

A Cloudflare Tunnel leads `https://hq.<your domain>` to Bot HQ on `127.0.0.1:8797`. The server serves the web app, the API
and WebSockets itself, so nothing else hosts the site. In `.env`, `APP_URL` and `SERVER_URL` are both that address.

## The AI tools

All off until `CLOUDFLARE_AI_ACCOUNT_ID` and `CLOUDFLARE_AI_TOKEN` are set (`server/src/cloudflare-ai.ts`).

| Tool | What it does | Permission |
| --- | --- | --- |
| Drawn avatars | Settings → Avatars → Describe it (FLUX.1 schnell) | Workers AI: Read |
| Backup model | Answers for the free model when Ollama Cloud and `FREE_FALLBACK` both fail, including when a key is refused. GLM 4.7 Flash unless `CLOUDFLARE_AI_MODEL` names another `@cf/…` model; `none` turns it off | Workers AI: Read |
| Page reader | `web_read` opens the page in Cloudflare's browser when Firecrawl can't, or has no key. Reddit and Facebook links are refused | Browser Run: Edit |
| Screenshots | `web_screenshot` saves a picture of a public page in the bot's Library, 20 an hour per account. Reddit and Facebook links are refused | Browser Run: Edit |
| Usage | Settings → Models → Cloudflare AI: the last 24 hours of model requests, failures, tokens and cost | AI Gateway: Read |

Usage needs an AI Gateway. Create one in the dashboard (AI → AI Gateway) **before** naming it in `CLOUDFLARE_AI_GATEWAY`:
with a name that does not exist, the model requests fail. Each request tells the gateway not to keep what was said, so
its log holds only the model, tokens, cost, time and result. Browser Run is not counted there, and neither are requests
9Router makes with its own Cloudflare key.

## Setting it up

1. Cloudflare dashboard → AI → AI Gateway: create a gateway, for example `bot-hq`.
2. My Profile → API Tokens → Create Token → Custom token. Give it only the three permissions above, for this one account.
3. Put these in Bot HQ's `.env` on the server, then restart Bot HQ. Never send the token through chat.

       CLOUDFLARE_AI_ACCOUNT_ID=…
       CLOUDFLARE_AI_TOKEN=…
       CLOUDFLARE_AI_GATEWAY=bot-hq

4. Settings → Models → Cloudflare AI: press **Test** on each tool.

To use the same models through 9Router as well, add the key under Settings → Models → Cloudflare Workers AI.

## Limits

The free plan has a daily allowance of model use and 10 browser minutes, and takes one page every 10 seconds. A second
page asked for sooner waits its turn once. Past the daily allowance the tools answer with an error until 00:00 UTC.
