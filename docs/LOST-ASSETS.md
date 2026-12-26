# Lost Assets

**Biz Apps → Lost Assets** shows the asset recovery dashboard from
[GustheTrader/LostAssets](https://github.com/GustheTrader/LostAssets) with the California State Controller's property
records. It runs as a service of its own on the same computer; Bot HQ serves it under `/lostassets/`.

## Who can open it

The records name people with their home addresses. Only the computer's owner, and accounts listed in
`LOSTASSETS_ALLOWED_EMAILS`, see the page or get an answer from it. Bots have no tool for it.

## What it can do to the database

Read it, nothing else. The file is opened read-only and there is no route that writes, deletes, exports or runs SQL.
Lookups use the file's indexes, a page at a time, and stop after 8 seconds with a "Load more". That matters: the file
is far bigger than memory, and one full read would slow everything else on the computer.

Searches work by owner name (last name first), full property ID, or highest value, with the owner's state and a
smallest balance. There is no search inside a name or by address: neither has an index.

Case files are saved in the browser they were made in, not on the server.

## Setup

1. Get the app and build its pages (any machine with Node 24 or later), then put the checkout on the server:

       npm ci --ignore-scripts && npm run build:hosted

   The server itself needs only `hosted/` and `dist-hosted/`, and no packages.

2. Run it as a service, as an account that can read the database but not write to it:

       LOSTASSETS_DB=/path/to/data.sqlite LOSTASSETS_KEY="$KEY" PORT=3420 node hosted/server.mjs

   `KEY` is a random value of 24 characters or more (`openssl rand -hex 32`).

   If the database is in WAL mode, keep its `-wal` and `-shm` files beside it: an account that cannot write there needs
   them to open the file. It listens on 127.0.0.1 only. It refuses to start if the database lacks the indexes it needs.

3. In Bot HQ's `.env`, then restart Bot HQ:

   | Variable | |
   | --- | --- |
   | `LOSTASSETS_URL` | `http://127.0.0.1:3420`. Unset: the page is off and hidden. |
   | `LOSTASSETS_KEY` | The same random value as the service. |
   | `LOSTASSETS_ALLOWED_EMAILS` | Optional. Accounts besides the owner, separated by commas. |
