# Night Shift Moment Migrator

[![Quality gate](https://sonarcloud.io/api/project_badges/measure?project=Yash-Padiya_Nightshift-moment-migrator&metric=alert_status)](https://sonarcloud.io/project/overview?id=Yash-Padiya_Nightshift-moment-migrator)

AI agents that move [Ghost](https://github.com/TryGhost/Ghost)'s code off the old `moment` date library
while you sleep, one file and one pull request at a time.

**[Watch the demo video (1:45)](https://drive.google.com/file/d/1uZpyANnnhcE-gPfpV-U6mbUJ6Y_nnk53/view?usp=sharing)**

Built for the [Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift) by WeMakeDevs,
Sonar and Future AGI, December 17 to 23, 2026.

**Team:** Pratham Shah, Yash Padiya and Jenil Malaviya

## Hackathon submission

| What | Where |
| ---- | ----- |
| Demo video | [Google Drive](https://drive.google.com/file/d/1uZpyANnnhcE-gPfpV-U6mbUJ6Y_nnk53/view?usp=sharing) |
| SonarQube Cloud, this repository | [Nightshift-moment-migrator](https://sonarcloud.io/project/overview?id=Yash-Padiya_Nightshift-moment-migrator) |
| SonarQube Cloud, the code being migrated | [TryGhost-Ghost fork](https://sonarcloud.io/project/overview?id=Yash-Padiya_TryGhost-Ghost) |
| Log of the 6-hour unattended run | [runs/2026-12-23T05-44-08-219Z-66747.jsonl](runs/2026-12-23T05-44-08-219Z-66747.jsonl) |
| Morning report of that run | [runs/shift-2026-12-23T05-44-08-219Z.md](runs/shift-2026-12-23T05-44-08-219Z.md) |
| Pull-the-plug logs | [before the kill](runs/2026-12-23T11-59-01-193Z-411363.jsonl), [after the restart](runs/2026-12-23T12-00-14-072Z-413905.jsonl) |
| Pull requests the agents opened | [Ghost fork](https://github.com/Yash-Padiya/TryGhost-Ghost/pulls?q=is%3Apr) |

## What happened on our 6-hour shift

On December 23 the agents ran from 11:14 AM to 5:14 PM IST with no interruptions.

| Result | Count |
| ------ | ----- |
| Files migrated, each in its own merged pull request | 32 |
| Pull requests that reached the SonarQube gate | 35 |
| Times the gate failed a change | 5 |
| Files set aside after an error, to retry next shift | 9 |
| Items left for a person | 38 |
| Files still using `moment` | 59 |
| Tirion runs | 199 |
| Estimated model cost at list prices | $1.91 |

It was not a perfect night. At 11:48 AM the network dropped and three files failed in a row. The agents
waited five minutes, tried again and carried on. Many of the items left for a person are files with no
unit test, or files where Tirion made no change. The agents leave those alone instead of guessing.

## Why this job

`moment` is in maintenance mode, and its maintainers suggest newer libraries for new work. Ghost has
already started moving to [Luxon](https://moment.github.io/luxon/).

The work is repetitive and easy to get slightly wrong: time zones, daylight saving and format strings all
behave a little differently. That makes it a good job for agents, as long as something strict checks every
change.

## What the agents do

```mermaid
flowchart LR
    S[Scout<br/>finds files using moment] --> F[Fixer<br/>Tirion edits one file]
    F --> R[Reviewer<br/>tests, lint, Tirion review,<br/>SonarQube gate]
    R -->|passed| M[Merger<br/>merges the PR]
    R -->|failed, with the reasons| F
    M --> L[Scribe<br/>pushes the logs]
    L -.->|end of shift| P[Reporter<br/>morning report on Discord]
```

| Agent | Job |
| ----- | --- |
| **Fixer** | Gives one file to Tirion in a separate git worktree. Besides that file, only Ghost's list of known lint violations may change. Anything else is rejected. |
| **Reviewer** | Runs the file's unit tests, the type check and Ghost's own lints. A second, read-only Tirion reviews the diff. If all of that passes, it opens the pull request and waits for SonarQube's result on that exact commit. |
| **Merger** | Merges the pull request only if the Reviewer passed that commit. |
| **Scribe** | Commits and pushes the logs in `runs/`. |
| **Reporter** | Sends the morning report when the shift ends. |

The Scout is plain code, not an agent. When a check fails, the reasons, including each SonarQube issue, are
saved and given to the Fixer for its next attempt. After `MAX_ATTEMPTS` failures the file is left for a
person.

Most files move to Luxon. Ghost's lint rules forbid Luxon in its services folder, so those files move to
plain `Date` and Ghost's own `#support/time` helpers.

### How Tirion, Omega and SonarQube work together

- **[Omega](https://github.com/future-agi/omega)** is what our agents are made with. All five are Omega agents,
  and Omega runs them and saves a checkpoint after every step. We use `omega-core` for the workflow, `omega-sdk` for the agents and tools, and `omega-memory` for lessons
  from failed attempts.
- **Tirion** makes every change to Ghost's code. The Omega agents follow fixed rules and never edit code
  themselves.
- **[SonarQube Cloud](https://sonarcloud.io)** decides what can merge. Nothing is merged until its quality
  gate passes.

## The morning report

At the end of a shift, a short message arrives on Discord. This is part of the one from our 6-hour run:

> ☀️ **Good morning!** While you slept, the agents moved 32 files off moment.
>
> 🛡️ SonarQube: 32 passed, 5 failed<br/>
> ⏸️ 9 files set aside, retried next shift<br/>
> 🤖 199 Tirion runs · 37.2M tokens · $1.91 · 6.0 h<br/>
> 📉 59 files still on moment

It also links the merged pull requests and lists what needs a person. The full version, with every file and
every Tirion run, is saved as `runs/shift-<time>.md`.

## The pull-the-plug test

We killed the program with `kill -9` while the Reviewer was working, then started it again:

| Time (UTC) | Log entry | Meaning |
| ---------- | --------- | ------- |
| 11:59:01 | `fix.started` | The Fixer starts on a file |
| 11:59:05 | `review.started` | The fix is saved and the review begins |
| | `kill -9` | Everything stops |
| 12:00:14 | `run.resumed`, `next: ["reviewer"]` | The restart goes straight to the review |

There is no second `fix.started`, so the finished work was not done again. The file itself was later set
aside, because SonarQube's result for its pull request did not arrive in time.this is create a worst consequences

To try it yourself:

1. Run `DRY_RUN=false MAX_FILES_PER_RUN=1 npm start`. This is live: it opens a pull request on your fork,
   and merges it if every check passes.
2. When the newest `.jsonl` log in `runs/` shows `review.started`, run `pkill -9 -f "src/index.js"` in another terminal.
3. Run the command from step 1 again and look for `run.resumed` in the new log.

A step that was running when the program was killed runs again. That is safe, because a saved fix is not
rewritten and an open pull request is reused.

## How to run it

### You need

- **Node 24.24 or newer** (the agents alone run on 22.18, but Ghost's tests need more)
- **pnpm 12.29.0**, the version Ghost uses: `npm install -g pnpm@12.29.0`
- **Tirion**, signed in to a model provider
- **GitHub CLI (`gh`)**, and permission to push to your own fork of Ghost
- **SonarQube Cloud**, checking pull requests on that fork. Ours uses the workflow
  `.github/workflows/sonarcloud-pr.yml` in the fork.

### Set up

Keep this repository and the Ghost fork side by side:

```bash
git clone https://github.com/Yash-Padiya/Nightshift-moment-migrator.git
git clone https://github.com/Yash-Padiya/TryGhost-Ghost.git
cd Nightshift-moment-migrator
npm ci
cp .env.example .env   # first time only, this replaces an existing .env
npm test
```

Then fill in `.env`:

- `GH_TOKEN` and `SONAR_TOKEN`
- `DISCORD_WEBHOOK_URL`, if you want the report on Discord. Create one in the channel's settings under
  **Integrations → Webhooks**.
- `GHOST_FORK_REPO` and `SONAR_GHOST_PROJECT_KEY`, if you use your own fork. Clone that fork in the step
  above.

Never commit `.env`. Git already ignores it.

### Run

Start with a dry run. It only makes a plan and changes nothing on the fork:

```bash
npm run shift:dry
```

When you are happy with the plan, start the real shift:

```bash
npm run shift
```

**`npm run shift` is live.** It opens pull requests on the fork and merges the ones that pass. Set
`AUTO_MERGE=false` to merge them yourself.

| Command | What it does |
| ------- | ------------ |
| `npm run shift` | The live shift, 6 hours by default, then the morning report |
| `npm run shift:dry` | The same shift as a dry run |
| `npm start` | One batch of files. Follows `DRY_RUN` in `.env`. |
| `npm run tick` | Runs tonight's batch if it is due (02:00 UTC) and has not run. Made for cron. |
| `npm run report` | Prints the status of every file so far |
| `npm run discord` | Sends the last report again, or a test message |
| `npm test` | Runs the tests |

<details>
<summary>Running it every night with cron</summary>

Cron has a short `PATH`, so set one that contains `node`, `pnpm`, `tirion` and `gh`:

```cron
PATH=/usr/local/bin:/usr/bin
*/15 * * * * cd /path/to/Nightshift-moment-migrator && npm run --silent tick
```

</details>

<details>
<summary>All settings</summary>

| Variable | Default | What it does |
| -------- | ------- | ------------ |
| `GH_TOKEN` | *(empty — secret)* | Used by `gh` to open PRs. Empty uses your `gh` login. |
| `GHOST_FORK_REPO` | `Yash-Padiya/TryGhost-Ghost` | The only repository PRs may target. `TryGhost/Ghost` is refused. |
| `GHOST_BASE_BRANCH` | `main` | Branch to read and to open PRs against. |
| `GHOST_REPO_PATH` | `../TryGhost-Ghost` | Local clone of the fork. |
| `GHOST_PACKAGE_DIRS` | `ghost clients/admin` | Folders in that clone with a `package.json` and unit tests. |
| `GHOST_TYPECHECK_COMMAND` | `pnpm nx run {package}:test:types` | Type check at the repo root; `{package}` is the package name. Empty skips it. |
| `GHOST_BOUNDARIES_COMMAND` | `pnpm lint:boundaries` | Ghost's boundary lint, run at the repo root with the file appended. A lint that fails without the change too is ignored. Empty skips it. |
| `GHOST_OXLINT_COMMAND` | `pnpm lint:oxlint` | Ghost's oxlint, run the same way. |
| `GHOST_FORMAT_COMMAND` | `pnpm exec oxfmt` | Ghost's formatter, run on the changed files before the checks; its changes get a commit of their own. Empty skips it. |
| `CODE_REVIEW` | `true` | A second, read-only Tirion reviews each diff before its PR. |
| `MIGRATION_SCOPE` | `ghost/core/server ghost/core/frontend ghost/test/unit clients/admin/src` | Subtrees to migrate, in order. |
| `GHOST_TOOL_DIR` | `~/.local/opt/node24/bin` | Folder with the `node` and `pnpm` Ghost needs; put first on `PATH` when it exists. A live run does not start while a tool is missing. |
| `GHOST_INSTALL_COMMAND` | `pnpm install --frozen-lockfile` | Run once in the worktree; empty skips it. |
| `GHOST_BUILD_COMMAND` | `pnpm build:assets` | Builds assets the tests read; empty skips it. |
| `GHOST_TEST_COMMAND` | `pnpm vitest run` | Test command; test files are appended. |
| `TIRION_BIN` | `tirion` | Tirion executable. |
| `SONAR_TOKEN` | *(empty — secret)* | Reads quality gates. |
| `SONAR_HOST_URL` | `https://sonarcloud.io` | SonarQube Cloud base URL. |
| `SONAR_GHOST_PROJECT_KEY` | `Yash-Padiya_TryGhost-Ghost` | Project that analyses the fork. |
| `MAX_ATTEMPTS` | `3` | Attempts per file before `needs-human`. |
| `MAX_FILES_PER_RUN` | `5` | Most files handled in one run. |
| `RETRY_LIMIT` | `4` | Retries for a temporary error. |
| `RETRY_DELAY_SECONDS` | `30` | Wait before the first retry; doubles each time. |
| `TIRION_TIMEOUT_SECONDS` | `900` | Limit for one Tirion run. |
| `TEST_TIMEOUT_SECONDS` | `900` | Limit for the install and for one test run. |
| `SONAR_GATE_TIMEOUT_SECONDS` | `900` | Wait for the quality gate. |
| `DRY_RUN` | `true` | Plan and log only: no Tirion run, worktree, push or PR. |
| `AUTO_MERGE` | `true` | `true` squash-merges a PR whose tests and gate passed; `false` leaves it open. |
| `RUNS_DIR` | `runs` | Logs and reports. |
| `SHIFT_HOURS` | `6` | Length of `npm run shift`. |
| `BLOCKED_WAIT_SECONDS` | `300` | Wait before trying again after a blocked night, within the shift. |
| `PUSH_LOGS` | `true` | The Scribe commits and pushes `runs/` after a live shift. |
| `DISCORD_WEBHOOK_URL` | *(empty — secret)* | Discord channel webhook for the morning report. Never commit it. |
| `STATE_DIR` | `.state` | Progress, checkpoints, lessons and the worktree. |

</details>

## When something goes wrong

- **A short problem**, such as a timeout or a lost connection, is retried with a longer wait each time.
- **A problem with one file** sets that file aside, and the agents move on to the next.
- **A bigger problem**, such as a failed sign-in or three files failing in a row, pauses the shift. It tries
  again after `BLOCKED_WAIT_SECONDS`.
- **A crash or restart** continues the same shift from the last saved step.

These errors do not count as failed attempts. To retry a file marked `needs-human`, delete its entry from
`progress.json` in the `STATE_DIR` folder.

Every step is written to `runs/<time>-<pid>.jsonl` with a timestamp.

## Safety

- Pull requests go only to the fork. The code refuses to use `TryGhost/Ghost`.
- Each pull request migrates one file, so it is easy to review or undo.
- Only the exact commit that passed the tests and the quality gate can be merged.
- Tirion has no shell access here, and it stops instead of approving anything that needs a person.
- The GitHub and SonarQube tokens are hidden from Tirion and the test runs, and removed from logs and reports.

## AI tools used

- **Omega** (Future AGI): the framework the five agents are made with and run on.
- **Tirion**: the main coding tool. It built the agents using Claude Sonnet 5.5, and makes every change to
  Ghost's code. The 6-hour run used Claude Haiku 5.5.
- **Claude Code** (Claude Opus 5.5): reviewed this repository and the fork before the run, and fixed the
  boundary-lint handling, the dry-run state, the morning report and the docs.
- **Claude** (Claude Opus 5.6): edited the demo video from our screen recordings and rewrote this README.

## License

[MIT](LICENSE)
