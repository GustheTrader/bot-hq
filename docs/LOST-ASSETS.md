# Lost Assets

The page at `/lostassets/` on Bot HQ's address (it has no sidebar entry) shows the asset recovery dashboard from
[GustheTrader/LostAssets](https://github.com/GustheTrader/LostAssets) with the California State Controller's property
records. It runs as a service of its own on the same computer; Bot HQ serves it under `/lostassets/`.

## Who can open it

The records name people with their home addresses. Only the computer's owner, and accounts listed in
`LOSTASSETS_ALLOWED_EMAILS`, see the page or get an answer from it. Bots have no tool for it; the one thing an agent can be given is a brief, by hand (see Letters and calls). The CRM is told the name of
whoever is signed in, for its activity log.

## What it can do to the database

Read it, nothing else. The file is opened read-only and there is no route that writes, deletes, exports or runs SQL.
Lookups use the file's indexes, a page at a time, and stop after 8 seconds with a "Load more". That matters: the file
is far bigger than memory, and one full read would slow everything else on the computer.

Searches work by owner name (last name first), full property ID, or highest value, with the owner's state and a
smallest balance. There is no search inside a name or by address: neither has an index.

## The CRM

With `LOSTASSETS_CRM_DB` set on the service, the dashboard has a CRM: add records from the search, follow each lead on a
board, and keep its contacts, tasks and notes. It is a small file of its own; the property database is never changed, and
Bot HQ stores nothing about a lead, except a brief you give to an agent. Everyone who may open Lost Assets shares it. Case files saved in a browser before the
CRM existed are still shown in that browser.

### Finding heirs and business contacts

"Find heirs and contacts" on a lead, or "Move to CRM" on a selection of records, queues a job for each lead.
Bot HQ (`server/src/lostassets-research.ts`) takes them one at a time, searches the public web with `FIRECRAWL_API_KEY`, reads up to four pages and asks the free model
who can claim. For a business it looks for whether it is still active, who took it over, and a published contact.

- **What is sent out:** the owner's name, city and state to the search service, and those with the holder and property type
  to the model, together with the text of the public pages it read. No street address, property ID or balance from the
  property records.
- **What comes back** is checked against the page it cites (or its search result, when the page can't be read): a name or
  quote that isn't there is dropped, and a relationship, email or phone is left out unless it stands near that name.
  Text on a page that is addressed to a program ("note to AI assistants") is not taken as evidence.
- **Sites it skips:** a fixed list of known people-search sites and claim portals (`server/src/heir-swarm/safety.ts`), also when
  another link leads there. A site that isn't on the list yet can still turn up. It contacts nobody and files nothing.
- **A person decides.** Each finding waits to be confirmed or rejected, with a reason. A shared name is the usual mistake, so
  the page says whether the source names the owner's city.
- **Cost:** up to three searches, four page reads and one model call for each lead, at most 100 leads in 24 hours. More
  may wait: the best leads go first and the rest go on by themselves the next day, until somebody presses "Stop waiting research".

### Letters and calls

In the Active Pipeline a lead's case study starts with a letter for each contact, what to say on the phone, and assignments.
The letter and the call script are fixed wording filled in from the CRM. No model writes them, and nothing is sent or
dialed: a person prints, mails, emails or calls, then records how it went.

An assignment can go to one of your agents. "Give (agent) the brief" (`server/src/lostassets-agents.ts`) puts a brief in
that agent's chat, once, and only when somebody presses it.

- **In the brief:** the contact's name and relationship, the name on the property, its type, holder and total, and the rules to keep.
- **Not in it:** phone number, email, addresses and property IDs. It also tells the agent to prepare only and not to look the
  person up. These are precautions, not a lock: an agent with web or browser tools could still find public contact details,
  and one with a mail tool could write to them. Pick an agent without those if that matters.
- **Where it ends up:** in that chat, and so with the agent's model provider, in Bot HQ's database and its backups, and
  readable by anyone who can open the chat. It can't be fully taken back, not by calling the assignment off or marking the
  person Do not contact either. Clearing the chat only starts a new one: the old messages stay in Bot HQ's database. Copies
  in GitHub and R2 backups, and what the model provider keeps, follow their own rules.

Bots can't call people. Bot HQ has no phone line, and in the US a call with an AI voice needs the person's consent
beforehand (FCC, February 2024).

### Getting better at it

The Research Lab's self-improvement panel has a second choice, "Finding heirs (Lost Assets)". It tests changes to the
prompt on invented families (`server/src/heir-research-suite.ts`), with held-out ones to catch luck. The panel says whether
the result is worth using; a person decides whether to promote it. From real work it is told only how many findings were confirmed or rejected and why, never a name.

## Setup

1. Get the app and build its pages (any machine with Node 24 or later), then put the checkout on the server:

       npm ci --ignore-scripts && npm run build:hosted

   The server itself needs only `hosted/` and `dist-hosted/`, and no packages.

2. Run it as a service, as an account that can read the property database but not write to it:

       LOSTASSETS_DB=/path/to/data.sqlite LOSTASSETS_KEY="$KEY" PORT=3420 node hosted/server.mjs

   `KEY` is a random value of 24 characters or more (`openssl rand -hex 32`).

   Add `LOSTASSETS_CRM_DB=/path/private/crm.sqlite` for the CRM. The service's account needs to read and write this
   file and its folder (the property database stays read-only). It holds people's details, so no other account should be able
   to open the folder. A dated copy is kept there each day for seven days.

   `scripts/r2-nightly.py` also puts a copy in the private R2 backups bucket each night, as `lostassets-crm.db` beside the
   database copies (it looks in `/var/lib/lostassets/crm/`, or at its own `LOSTASSETS_CRM_DB`). Daily copies are kept about
   a week and Sunday's about five weeks, so a lead deleted from the CRM stays in those copies until they expire. To restore
   one: stop the service, move the file `LOSTASSETS_CRM_DB` names (`crm.sqlite` above) and its `-wal` and `-shm` files
   aside, put the copy in its place under the same name, owned by the service's account with mode 600, and start the
   service.

   If the database is in WAL mode, keep its `-wal` and `-shm` files beside it: an account that cannot write there needs
   them to open the file. It listens on 127.0.0.1 only. It refuses to start if the database lacks the indexes it needs.

3. In Bot HQ's `.env`, then restart Bot HQ:

   | Variable | |
   | --- | --- |
   | `LOSTASSETS_URL` | `http://127.0.0.1:3420`. Unset: the page is off and hidden. |
   | `LOSTASSETS_KEY` | The same random value as the service. |
   | `LOSTASSETS_ALLOWED_EMAILS` | Optional. Accounts besides the owner, separated by commas. |
