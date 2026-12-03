# Skill packs

The skill library (`server/src/skill-library.ts`) has three built-in sources: Zo's `Skills` folder, the primary
Hermes agent's skills and Anthropic's public skills. **Skill packs** add more: outside GitHub repos of `SKILL.md`
folders. Each pack is its own source. Its skills show up in Settings → Skills and in the composer's skill menu, can be
turned on per agent, and are served to every bot by `skills_list` / `skill_read` and as `skill://<pack>/<path>`.

A skill's text becomes an agent's instructions. So every pack is **pinned to a commit someone has read**. Nothing
follows a branch, and nothing updates on its own.

## Packs in the list

`server/skill-packs.json`. Each pack was read at its commit on 2026-12-02.

| Key | Repo | Skills | Left out |
| --- | --- | --- | --- |
| `mattpocock` | mattpocock/skills | engineering and productivity (tdd, diagnosing-bugs, code-review, handoff…) | `in-progress/` (unfinished), `setup-matt-pocock-skills` (installs the pack into a coding tool) |
| `superpowers` | obra/superpowers | development workflow (brainstorming, writing-plans, systematic-debugging…) | `using-superpowers`, `diagnosing-superpowers` (about the Superpowers plugin itself) |
| `marketing` | coreyhaines31/marketingskills | marketing (copywriting, SEO, CRO, cold email, pricing…) | none |
| `humanizer` | blader/humanizer | one skill, `humanizer:humanizer` | none |

Not added:
- **find-skills** (vercel-labs/skills). It tells the agent to install more skills at run time (`npx skills add`). That skips the review step this whole setup exists for.
- **docx / pdf / pptx / xlsx**. These come from anthropics/skills, which is already a built-in source. They are source-available, not open source, so the library's license check keeps them out on purpose.
- **Trading and exchange kits** (Bithumb, Bitget, prediction markets and the like). They act with money. `validatePacks` refuses any pack whose key, label or repo looks like one. Adding one takes the owner's go-ahead first, and then a deliberate code change to the `MONEY_KIT` pattern in `server/src/skill-packs.ts`. Editing the JSON alone won't do it.

## Where packs live

`SKILLS_PACKS_DIR`, default `/home/workspace/Skills-packs` on Zo (`$DATA_DIR/workspace/Skills-packs` with a data
folder). There is one folder per pack key, each a shallow git checkout detached at the pinned commit. A one-skill repo
(`"path": "."`) is nested one level deeper (`Skills-packs/humanizer/humanizer`), so its folder is the skill.

The server offers a pack only when all of these hold (`--check` names the one that fails):
1. it is in `server/skill-packs.json`;
2. its checkout's `.git/HEAD` is exactly the pinned commit (`wrong-commit` otherwise). If someone pulls by hand, the pack disappears until it is synced back;
3. `git status` in the checkout is empty, ignored files included (`changed`): an edited or added `SKILL.md` is never served;
4. the skills folder really is inside the checkout, with no symlink leading out, and a one-skill pack's folder holds only its checkout (`unsafe`);
5. the repo root has a LICENSE file of the kind the list declares, MIT or Apache (`no-license`).

Whether a pack is ready is checked at most every 30 seconds.

A skill that an agent has on, but whose pack is no longer offered, shows in Settings → Skills as "No longer on the
computer". The agent's instructions leave it out until the pack is back.

## Sync on Zo

```sh
cd /home/workspace/Projects/bot-hq/server
npx tsx scripts/sync-skill-packs.ts            # every pack (or: npm run skills:sync)
npx tsx scripts/sync-skill-packs.ts --only marketing
npx tsx scripts/sync-skill-packs.ts --check    # no network: which packs are ready, and how many skills each has
```

Bot HQ picks up the change within 30 seconds (the library listing is cached that long). No restart is needed. Zo
has no cron daemon, so run the sync after any merge that changes `skill-packs.json`. The script exits non-zero if
any pack did not end up ready. It reads `../.env` the way the server does, so a `SKILLS_PACKS_DIR` set there is
the folder it syncs (it prints the folder first). It never deletes a pack folder: it only names folders that are no
longer in the list. Inside each checkout it does remove untracked files (`git clean`), so don't keep your own files
there.

## Add a pack

1. **Find the skills folder.** Most repos keep skills in `skills/<name>/SKILL.md` (`"path": "skills"`). If the whole repo is one skill, use `"path": "."`. Category folders are fine (`skills/engineering/tdd`), up to four levels.
2. **Check the license.** The repo root needs an MIT or Apache-2.0 `LICENSE` file.
3. **Pin a commit.** Run `git ls-remote https://github.com/<owner>/<repo> HEAD` and use the full 40-character hash. A branch or tag is refused.
4. **Read the skills at that commit.** At least skim every `SKILL.md`, and look closely for: piped installs (`curl … | sh`), anything that installs more skills or plugins at run time, sending data to outside URLs, handling of secrets, and instructions to ignore other rules. Leave out unfinished or tool-specific skills with `exclude` (folder paths under `path`).
5. **Add the entry** to `server/skill-packs.json`:
   ```json
   {
     "key": "mypack",
     "label": "My pack",
     "repo": "https://github.com/owner/repo",
     "commit": "<40-character hash>",
     "path": "skills",
     "exclude": [],
     "license": "MIT",
     "reviewed": "YYYY-MM-DD",
     "notes": "What it is for, and why anything is left out."
   }
   ```
   The `key` becomes the source in skill ids (`mypack:<path>`). Use 2–24 lowercase letters, digits or dashes, starting with a letter, and not `zo`, `hermes`, `anthropic` or `all`. `exclude` is for packs with skill folders; a one-skill pack (`"path": "."`) cannot have one.
6. **Run the tests** (`server/test/skill-packs.test.ts` checks the shipped list), open a PR, merge, deploy, then run the sync on Zo.

## Update a pack

```sh
npx tsx scripts/sync-skill-packs.ts --latest
```

This prints each pack's upstream head and a GitHub compare link from the pinned commit (it exits 1 if any repo could not be read). Read the diff of the
`SKILL.md` files. Then put the new hash in `commit` and today's date in `reviewed`, open a PR, and sync after it
merges.

Changing a pack's `path` to or from `"."` changes where its checkout goes. The sync refuses to touch the old
layout: move `Skills-packs/<key>` away first, then sync.

## Remove a pack

Delete its entry from `server/skill-packs.json`. The server stops offering it right away. Once the change is
deployed, delete `Skills-packs/<key>` on Zo by hand. Agents that had its skills on keep the ids, which show as no
longer on the computer, so turn them off there.
