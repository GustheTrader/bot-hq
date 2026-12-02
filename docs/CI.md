# CI

Every pull request and every push to `main` runs type checks, tests and the build on Linux (GitHub's
`ubuntu-latest`, Node 22). Windows comes in sprint 2. CI alone does not stop a merge: a red check blocks
merge only after a repository admin adds the ruleset below. Each of the three repos needs its own ruleset.

## Checks per repository

| Repository | Workflow | Check (job) name | What it runs |
| --- | --- | --- | --- |
| bot-hq | `.github/workflows/ci.yml` | `typecheck` | `npm ci`; server and web `tsc`; Code Mode Worker `npm ci` and `tsc` (TypeScript pinned in `codemode/package.json`) and a `wrangler deploy --dry-run` bundle (nothing is deployed) |
| bot-hq | `.github/workflows/ci.yml` | `server tests (node 22)`, `server tests (node 24)` | `npm ci`, ripgrep from apt, then `tsx --test --test-timeout=300000 test/*.test.ts` in `server/` (about 400 tests) |
| bot-hq | `.github/workflows/ci.yml` | `web tests and build` | web tests, then `npm run build` (web, then server) |
| bot-hq | `.github/workflows/a2ui-durable.yml` | `a2ui-durable` | Rust agent `cargo test`, relay test, crash E2E. **Path-filtered**: read the note below |
| Build-flow | `.github/workflows/ci.yml` | `backend` | `npm ci`, `tsc --noEmit`, build, then `scripts/e2e-ci.sh` (the auth, builder and field end-to-end scripts against scratch servers on a Redis service container) |
| Build-flow | `.github/workflows/ci.yml` | `frontend` | `pnpm install --frozen-lockfile`, `tsc -b`, `eslint .`, the office and crew field Vite builds |
| SierraHomePro | `.github/workflows/ci.yml` | `typecheck` | `npm ci`, `npm run lint` (`tsc --noEmit`) |
| SierraHomePro | `.github/workflows/ci.yml` | `build` | `npm ci`, `npm run build` |

`--test-timeout` applies to each test and to each test file, but it only catches async hangs: a test still
awaiting something (a promise, a socket, a timer) after 5 minutes fails instead of running until the job
times out. A test stuck in synchronous code (a loop that never yields) blocks the event loop, so the timeout
never fires. Every job has a `timeout-minutes` limit (15 minutes, 20 for the server tests), and when it is
reached GitHub cancels the job and the check goes red, so a synchronous hang still blocks the merge. It just
takes the full job limit.

**`a2ui-durable` is path-filtered.** It runs only when a pull request touches the paths listed in
`a2ui-durable.yml`. A required check that never runs stays "Expected" and blocks the merge for good. Do one
of these before you require it:

- Leave it out of the ruleset (the commands below do this). It still runs and shows red on the pull
  requests it covers.
- Remove the `paths:` filters from `a2ui-durable.yml`, so it runs on every pull request (each run then
  includes a Rust build), and then add `{"context": "a2ui-durable", "integration_id": 15368}`.

## Making a red check block merge (repo admin only)

This needs admin on each repository. Branch rulesets work on public repositories on every plan.
`integration_id` 15368 is the GitHub Actions app. Setting it means only Actions can report these checks, so
a commit status with the same name from anyone else does not count.

Merge the CI pull request first, then run the command for each repository:

```sh
# bot-hq
gh api -X POST repos/GustheTrader/bot-hq/rulesets --input - <<'JSON'
{
  "name": "main: CI must pass",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "bypass_actors": [],
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "pull_request", "parameters": {
        "required_approving_review_count": 0, "dismiss_stale_reviews_on_push": false,
        "require_code_owner_review": false, "require_last_push_approval": false,
        "required_review_thread_resolution": false } },
    { "type": "required_status_checks", "parameters": {
        "strict_required_status_checks_policy": false,
        "required_status_checks": [
          { "context": "typecheck", "integration_id": 15368 },
          { "context": "server tests (node 22)", "integration_id": 15368 },
          { "context": "server tests (node 24)", "integration_id": 15368 },
          { "context": "web tests and build", "integration_id": 15368 }
        ] } }
  ]
}
JSON
```

For Build-flow, run the same command against `repos/GustheTrader/Build-flow/rulesets` with this
`required_status_checks` list:

```json
[ { "context": "backend", "integration_id": 15368 }, { "context": "frontend", "integration_id": 15368 } ]
```

For SierraHomePro, run it against `repos/GustheTrader/SierraHomePro/rulesets` with this list:

```json
[ { "context": "typecheck", "integration_id": 15368 }, { "context": "build", "integration_id": 15368 } ]
```

To do the same in the web UI, go to Settings → Rules → Rulesets → New branch ruleset. Set the target to
the default branch, then turn on "Restrict deletions", "Block force pushes", "Require a pull request before
merging" (0 approvals) and "Require status checks to pass". For the last one, add the check names from the
table and pick "GitHub Actions" as the source.

Choices made in the ruleset:

- **No bypass actors.** An admin cannot merge on red by accident. To allow an emergency override, add
  `{"actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "pull_request"}` (5 is the Admin role).
- **Branch need not be up to date** (`strict_required_status_checks_policy: false`). Requiring it would
  force a rebase and a full rerun after every merge to `main`. Set it to `true` if merge skew causes
  trouble.
- **Pull request required, 0 approvals.** Nothing pushes to `main` directly today (every commit is a merged
  PR), and Zo's auto-deploy only pulls, so this changes nothing in the current flow.

To check the ruleset: `gh api repos/GustheTrader/<repo>/rulesets`, then open a pull request with a
deliberate type error. The check goes red and the merge button stays disabled.

## Things to know

- **better-sqlite3** ships N-API prebuilt binaries inside its npm package, for Linux, macOS and Windows on
  x64 and arm64. `npm ci` needs no compiler and no download. The server test job loads the binding before
  it runs the tests, so a broken binding fails fast with a clear error.
- **ripgrep** is a runtime dependency of the data plane (`server/src/dataplane/fs.ts`), and
  `data-fs.test.ts` runs it for real, so the server test job installs it with apt. Without `rg` on your
  PATH, that one test fails locally.
- **Node 22 and 24.** Fresh installs get Node 22 (`deploy/interserver/setup.sh`). Vite 8 needs 22.12 or
  newer. The two Node versions run the test runner differently: `provider-keys.test.ts` failed on 22 and
  passed on 24 until it was fixed, so the server tests run on both.
- **SierraHomePro PR #2.** Pull request runs use the workflow from the merge with the base branch. #2 gets
  checks only after `ci.yml` is on `main` and a new commit is pushed to #2 (or it is closed and reopened).
  Under the ruleset it cannot merge until then. Its branch already passes `typecheck` and `build`.
- **Run it locally.** These are the commands from `ci.yml`, job by job, from the repo root (the server tests
  need `rg` on your PATH, and CI runs them on Node 22 and on Node 24):

  ```sh
  # typecheck
  npm ci && npm ci --prefix codemode && npm run typecheck && npm run typecheck --prefix codemode \
    && (cd codemode && npx --no-install wrangler deploy --dry-run --outdir "$(mktemp -d)")
  # server tests (node 22 / node 24)
  (cd server && npx --no-install tsx --test --test-timeout=300000 test/*.test.ts)
  # web tests and build
  (cd web && npx --no-install tsx --test --test-timeout=120000 test/*.test.ts) && npm run build
  ```
