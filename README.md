# Night Shift Moment Migrator

A team of Omega agents runs overnight and migrates Ghost's code (`MIGRATION_SCOPE`, starting with
`ghost/core/server`, in my fork [`Yash-Padiya/TryGhost-Ghost`](https://github.com/Yash-Padiya/TryGhost-Ghost))
off `moment`/`moment-timezone`, one file at a time: to [Luxon](https://moment.github.io/luxon/), or, in
Ghost's services, where Ghost's boundary lint forbids Luxon, to plain `Date` and Ghost's own `#support/time`.
Tirion makes each code change, the file's unit tests and the SonarQube Cloud quality gate check it,
and a passing PR is merged unless `AUTO_MERGE=false`. Every step is logged with a timestamp in `runs/`, and progress
is saved to disk so a killed process resumes from its last saved step.

## The shift and the morning report

`npm run shift` runs one shift of `SHIFT_HOURS` (default 6). It works batch after batch until the time
is up; if no file is left, it keeps checking every `BLOCKED_WAIT_SECONDS` rather than ending early, then the Reporter sends the morning report to Discord (`DISCORD_WEBHOOK_URL`)
and writes `runs/shift-<time>.md`. The shift is saved in `.state/shift.json`, so a restarted process
carries on with the same shift. A blocked night (for example, an outage) waits `BLOCKED_WAIT_SECONDS`
and tries again until the shift's time is up.

- **Reporter** (agent) posts a short morning message: what merged (with PR links), the SonarQube
  result, tokens and cost, how many files are left, and what needs you. Discord messages are split at
  line breaks, never ping anyone, and do not expand links into preview cards.
- The full report goes to `runs/shift-<time>.md`: each agent's part, every file, and every Tirion run
  (tokens in and out, cache and reasoning tokens, estimated cost, model, time and tool calls). The same
  numbers are kept in `usage.jsonl` in the state folder.
- **Scribe** (agent) commits `runs/` to this repository and pushes it, when `PUSH_LOGS=true` and the
  shift is live. A dry run never pushes.

Nothing runs until you start it. `npm run shift` is live: it changes the fork, opens PRs and merges.

## Discord

The morning report goes to one Discord channel through an incoming webhook. The code is in
`src/discord.js`, and `DISCORD_WEBHOOK_URL` is the only setting it reads.

Setup:

1. In Discord, open the channel's settings, go to **Integrations → Webhooks**, choose **New Webhook**
   and copy its URL.
2. Put it in `.env` as `DISCORD_WEBHOOK_URL=...`. The URL is a secret: anyone who has it can post to
   the channel, so never commit it. `.env` is git-ignored.
3. Check it with `npm run discord`. This sends the last shift report again, or a test line when there
   is no report yet.

How it sends:

- Only a `https://` URL on `discord.com` or `discordapp.com` (or a subdomain of them) under
  `/api/webhooks/` is used. Any other URL, or an empty one, is refused and nothing is sent.
- The report is cut at line breaks into parts of at most 2000 characters, Discord's limit for one message.
- Every part sets `allowed_mentions` to no one, so no line pings anyone.
- Each request times out after 30 seconds. A failed request is retried `RETRY_LIMIT` times, with the wait
  from `RETRY_DELAY_SECONDS` doubling each time.
- The webhook URL is redacted from the logs and reports.

## Why

`moment` is in maintenance mode: its maintainers have declared it a legacy project and recommend
modern alternatives for new work. Ghost already agrees — Ghost's own
`ghost/core/server/overrides.js` states that the switch to Luxon is in progress. The migration is
mechanical, repetitive, and easy to get subtly wrong (timezones, DST, formatting tokens), which
makes it exactly the kind of work worth handing to a supervised agent team overnight instead of
doing it by hand file by file.

## How it works

```
scout ──► for each file, up to MAX_ATTEMPTS times:
            input ──► Fixer (fix_file) ──► Reviewer (review_file) ──► Merger (merge_pr) ──► Scribe (publish_log) ──► final
end of shift:  input ──► Reporter (send_report) ──► Scribe (publish_log) ──► final
```

- **Scout** (plain code) lists the files under `MIGRATION_SCOPE` that import `moment` or
  `moment-timezone` on `GHOST_BASE_BRANCH`.
- **Fixer** (agent) runs Tirion headless on one file in a git worktree under `.state/`, so your
  checkout is never touched. It rejects a change to any other file and commits the result on
  `nightshift/luxon/<file>`.
- **Reviewer** (agent) confirms the `moment` import is gone, formats the change with Ghost's `oxfmt`
  (Tirion has no shell, so the formatter's changes get a commit of their own), then runs the file's unit tests, the
  type check and Ghost's own lints (`pnpm lint:boundaries <file>`, `pnpm lint:oxlint <file>`). A second, read-only Tirion
  reviews the diff. If all pass, it pushes the branch, opens a PR on the fork and waits for the
  SonarQube quality gate on that exact commit. A failure, including the rule, line and message of each
  SonarQube issue on the PR, is saved with `omega-memory` and given to the Fixer on the next attempt.
- **Merger** (agent) squash-merges the PR, pinned to the tested commit, unless `AUTO_MERGE=false`.
- **Scribe** (agent) commits and pushes `runs/` after each file, when `PUSH_LOGS=true`.

Failing tests are run again on the unchanged file. If they fail there too, the file is set aside and no
attempt is used.

A file ends as `done`, or `needs-human` after `MAX_ATTEMPTS` failures or when no unit test covers it.
Errors never use up an attempt:

- **Temporary** (Tirion exit 75, or exit 1 after it gave up reconnecting; a timeout, rate limit, 5xx or lost connection from `git`, `gh` or
  SonarQube) is retried `RETRY_LIMIT` times, doubling the wait from `RETRY_DELAY_SECONDS`.
- **One file** (anything else, such as a rejected push or no quality gate result) sets the file aside
  as `deferred` and moves to the next. Later nights try it after the untouched files, and after
  `MAX_ATTEMPTS` such errors it becomes `needs-human`.
- **Everything** (sign-in refused, a missing tool, a failed dependency install, a full disk, an outage
  that outlasts the retries, or three files erroring in a row) stops the night with exit code 2.

The four migration agents run in one Omega workflow. The morning report is a second, short workflow (Reporter, then Scribe). Their Omega "model" is a fixed rule (call my one tool,
report its result), built with `functionModel` from `@future-agi/omega-core/testing`. The only
language model in the loop is the one Tirion uses.

The design follows Omega's cookbooks
[39 · crash-safe workflow](https://github.com/future-agi/omega/tree/main/examples/cookbook/39-crash-safe-workflow)
and
[41 · nightly scheduled agent](https://github.com/future-agi/omega/tree/main/examples/cookbook/41-nightly-scheduled-agent).

## Tools

| Tool | Role |
| ---- | ---- |
| Tirion | Main AI coding tool — makes every code change, headless, one file per invocation. |
| [SonarQube Cloud](https://sonarcloud.io) | Static analysis and the quality gate that each migration PR must pass. |
| Discord webhook | Channel for the morning report. Not an AI tool. |
| Omega (`@future-agi` packages only) | `omega-core` workflow, `omega-sdk` agents and tools, `omega-memory` lessons. |

## Other AI tools used

Required by the hackathon rules — every AI tool used on this project:

- Tirion — all repository code changes.
- Claude (`claude-sonnet-5-5`) — the model Tirion used to build the agents.
- Claude Code (Claude Opus 5.5) — pre-flight review of this repository and the fork; fixed the
  boundary-lint handling, the dry-run state, the morning report and these docs.

## Prerequisites

- **Node 24.24+** (see `.nvmrc`). The agents run on 22.18+, but Ghost's tests need more.
- **pnpm 12.29.0**, the version Ghost pins: `npm install -g pnpm@12.29.0`
- **Tirion**, signed in to a model provider and able to run `tirion --prompt`
- **GitHub CLI (`gh`)**, and `git push` access to your Ghost fork
- **SonarQube Cloud** analysing pull requests on the fork from CI: the fork's
  `.github/workflows/sonarcloud-pr.yml` scans every PR (automatic analysis is off for that project), and
  the Reviewer waits for that scan's quality gate on the exact commit it tested

## Setup

Clone this repository and your Ghost fork **side by side**:

```bash
git clone https://github.com/Yash-Padiya/Nightshift-moment-migrator.git
git clone https://github.com/Yash-Padiya/TryGhost-Ghost.git
cd Nightshift-moment-migrator
npm ci
cp .env.example .env   # first time only: this overwrites an existing .env
npm test
```

Fill in `GH_TOKEN` and `SONAR_TOKEN` in `.env`. It is git-ignored and must never be committed.
The agents branch from the fork's `origin/main` (fetched before each file), so your local checkout is never touched.

## Configuration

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

## Running it

```bash
npm start        # run now
npm run tick     # run only if tonight's run (due 02:00 UTC) has not happened
npm run report   # print the status of every file seen so far
npm run shift:dry # one dry-run shift: plans only, sends a report labelled as a dry run
npm run shift    # the live six-hour shift, then the morning report (changes the fork)
npm run discord  # send the last shift report again, or a test line
```

Start with `DRY_RUN=true`, check the files it lists, then set `DRY_RUN=false`. For the first real
run, `MAX_FILES_PER_RUN=1` keeps it small.

To run nightly, call `tick` from cron. Cron has a short `PATH`, so set one that contains `node`,
`pnpm`, `tirion` and `gh`:

```cron
PATH=/usr/local/bin:/usr/bin
*/15 * * * * cd /path/to/Nightshift-moment-migrator && npm run --silent tick
```

## Logs and morning report

Each run writes `runs/<time>-<pid>.jsonl`, one JSON line per step with a `time` field, and
`runs/report-<time>-<pid>.md`, listing each file's status, attempts, PR link and failure reason.
A shift adds `runs/shift-<time>.md`. After a live shift the Scribe commits `runs/` and pushes it when
`PUSH_LOGS=true`. `.state/` stays local. A dry run keeps its own progress, shift, checkpoint and outcome files, so it
never changes what a live run does. To retry a `needs-human` file, delete its entry from
`.state/progress.json`.

## Pull-the-plug test

1. Start `npm start` with `DRY_RUN=false`.
2. When the log shows `review.started`, run `kill -9` on the `node src/index.js run` process.
3. Run `npm start` again.

The new log shows `run.resumed` with `next: ["reviewer"]`, and the Fixer does not run again. A step
that was in progress at the kill runs again, which is safe: a committed attempt is not rewritten and
an open PR is reused. If a Tirion or test process outlived the kill, it is stopped first
(`orphan.killed`). `npm test` covers this case with a fake Tirion.

## Safety rules

- PRs go **only** to `GHOST_FORK_REPO`, and the push is refused unless the clone's `origin` is that
  repository.
- No PR is opened on failing unit tests. `AUTO_MERGE` is on by default, and merges only the exact commit that passed both the unit tests and the quality gate, only into
  `GHOST_BASE_BRANCH` of `GHOST_FORK_REPO`. If GitHub refuses the merge, the PR stays open and the
  report says why. The tests run on the PR branch, not on its merge with newer commits.
- Headless Tirion runs with `--access workspace`, no shell tool, and fails rather than approving
  anything that would need a person.
- `GH_TOKEN` and `SONAR_TOKEN` are removed from the environment of Tirion and the test runs, and
  redacted from logs and reports.
- One file per PR, so every change stays reviewable and revertible on its own.

## Links

- SonarQube Cloud projects: [agents](https://sonarcloud.io/project/overview?id=Yash-Padiya_Nightshift-moment-migrator),
  [Ghost fork](https://sonarcloud.io/project/overview?id=Yash-Padiya_TryGhost-Ghost)
- Demo video: TODO
- Team: TODO
