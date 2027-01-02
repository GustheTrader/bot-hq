# The job gate

Every bot's job goes through one gate: turns in a chat (from a person, a routine, another bot, Bot Central) and the
long jobs of the Hermes + Pi worker. **Bot Central → Jobs** lists them, with what waits for a yes. The code is
`server/src/job-gate.ts` (the jobs), `job-rules.ts` (the rules), `gate-hook.ts` (Hermes) and `pi-durable.ts` (the worker).

## The rules

`judge()` in `job-rules.ts` answers `allow`, `ask` or `block` about one command or file. No model is involved.

| | Hermes + Pi's worker | The computer owner's bots | Bots of other accounts |
| --- | --- | --- | --- |
| Reading, plain file work in its own folder | runs | runs | their sandbox decides |
| Other programs, scripts, the internet, paths outside its folder | asks | runs | their sandbox decides |
| Force push, push to `main`, merging, deploys, stopping services, deleting outside its folder, dropping tables, sign-in files | asks | asks | their sandbox decides |
| Wiping the system or a disk, shutting down | never | never | their sandbox decides |
| Bot HQ's own database and secrets | never | asks | their sandbox decides |

A question shows in the bot's chat and on the Jobs page, and counts in the sidebar. **Allow** is for that one step;
**Allow for this whole job** lasts until the job ends. Only the workspace owner can answer. Connected apps keep their
own approvals (Always allow and so on), which the Jobs page also lists.

## Pause and stop

A job that waits is not started while paused; the next one goes first. A running job holds before its next step: it
cannot be frozen in the middle of a command. Stop ends the job; what it did stays.

## How each kind of bot asks

- **Hermes + Pi's worker**: a hook inside Pi before every tool call. The job sleeps until the answer, also across restarts.
- **Hermes bots of the computer's owner**: a `pre_tool_call` hook in the bot's Hermes home (`bothq-gate.sh`), which asks
  `POST /mcp/<bot>/gate`. No answer means the command is not run. After 4.5 minutes the bot is told to end its turn; a
  later yes is kept for a day and the bot is told. `BH_GATE_HOOK=0` leaves the hook out.
- **Other programs** (Claude Code, Codex and so on): when they ask for permission to run a command.
- **Every bot**: Bot HQ's own tools hold while the job is paused, and refuse once it is stopped.

## What it does not do

It is a guard rail, not a wall. The rules read the command's text, so a script can do what its name does not say, and
a bot that runs as root could change its own hook. Thoth's home (`/root/.hermes`) is kept by hand, so it has no hook:
its turns are listed and can be paused and stopped, but its commands do not ask. A program set to full access may never ask.
