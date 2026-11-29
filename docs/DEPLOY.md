# Deploying

The web app on Vercel rebuilds itself from `main`. The server on the Zo computer is kept on `main` by
`scripts/auto-deploy.mjs`, run there as the process service `bothq-deploy`. It needs a git checkout of this
repository that can fetch; an installed copy without one is not covered.

Every 3 minutes it fetches `main`. When `main` has moved it:

1. pulls (fast-forward only) and, if package files changed, runs `npm install`;
2. builds the server and web app into `dist.next`, beside the running build;
3. waits until no bot is working or queued and no backup is running (there is no time limit);
4. swaps the builds, restarts `bot-hq`, and checks health.

If the build fails, nothing changes. If the new build does not come up healthy, the previous one is put back.
Either way that commit is not tried again; the next commit on `main` is.

It never resets or discards anything. With local commits, edited tracked files or another branch checked out, it
reports `blocked` and waits for a person.

Last result: `data/deploy/state.json`. Log: the service's log. A rollback restores the build, not the database, so
database changes must stay readable by the previous build.

To retry a commit that failed, remove `failed` from `data/deploy/state.json`.
To pause automatic deploys, stop the `bothq-deploy` service. One manual check:

    node scripts/auto-deploy.mjs --once
