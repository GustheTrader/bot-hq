# OpenSky

[OpenSky](https://github.com/saadkamal/opensky) (MIT) is a desktop agent: it controls the computer it is installed on, by voice or text. It is not a web app, so Bot HQ uses it in two ways.

## On a person's own computer

The OpenSky page in the sidebar (`web/src/components/OpenSkyView.tsx`) links to the official signed downloads. Nothing is installed by Bot HQ. When the release changes, update `VERSION` there; the app also updates itself.

## For bots on the server

The `opensky_look` tool (`server/src/opensky.ts`) runs OpenSky's command line on the bot's own screen.

- **Look and scroll only.** OpenSky refuses clicks and typing unless a person enters a code in a terminal within 24 seconds, and a server process has no terminal. Its built-in commands (`type …`, `press …`) skip that check, so a bot's words are always wrapped in a fixed question and never sent as a command.
- **Asks first.** Each look sends a picture of the screen to Ollama Cloud. The default permission is "ask"; change it under Permissions.
- **Owner's bots only.** Other accounts' screens are sealed off.
- **Runs as its own user** (uid 199001) with a new empty home folder each time. It gets the Ollama key and nothing else. Only root can switch users, so the tool is off where Bot HQ does not run as root.

### Setup

1. As root on the server, from the Bot HQ folder: `bash server/scripts/install-opensky.sh`. It installs one fixed release, by commit, in `/opt/opensky`, without running package install scripts.
2. An Ollama Cloud key (Settings → Subscriptions, or `OLLAMA_API_KEY`).
3. Restart Bot HQ if the key was set in the environment.

To use another folder, give it to the script (`install-opensky.sh /srv/opensky`) and set `OPENSKY_DIR` to the same folder, then restart Bot HQ. Optional: `OPENSKY_MODEL` (default `gemma4:31b`; it must read pictures).

To turn it off, remove that folder (`/opt/opensky`, or your `OPENSKY_DIR`): the tool disappears from the bots.
