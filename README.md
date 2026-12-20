# Night Shift Moment Migrator

Two Omega agents run overnight and migrate Ghost's server code (`ghost/core/server` in my fork
[`Yash-Padiya/TryGhost-Ghost`](https://github.com/Yash-Padiya/TryGhost-Ghost)) from
`moment`/`moment-timezone` to [Luxon](https://moment.github.io/luxon/), one file at a time.
Tirion makes each code change, the file's unit tests and the SonarQube Cloud quality gate check it,
and a passing PR is merged unless `AUTO_MERGE=false`. Every step is logged with a timestamp in `runs/`, and progress
is saved to disk so a killed process resumes from its last saved step.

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
            input ──► Fixer (fix_file) ──► Checker (check_file) ──► final
          ──► morning report
```

- **Scout** (plain code) lists the files under `MIGRATION_SCOPE` that import `moment` or
  `moment-timezone` on `GHOST_BASE_BRANCH`.
- **Fixer** (agent) runs Tirion headless on one file in a git worktree under `.state/`, so your
  checkout is never touched. It rejects a change to any other file and commits the result on
  `nightshift/luxon/<file>`.
- **Checker** (agent) confirms the `moment` import is gone and runs the file's unit tests. If they
  pass, it pushes the branch, opens a PR on the fork and waits for the quality gate on that commit.
  A failure, including the rule, line and message of each SonarQube issue on the PR, is saved with
  `omega-memory` and given to the Fixer on the next attempt. Unless `AUTO_MERGE=false`, a passing PR is
  then squash-merged.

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

The two agents run in one Omega workflow. Their Omega "model" is a fixed rule (call my one tool,
report its result), built with `functionModel` from `@future-agi/omega-core/testing`. The only
language model in the loop is the one Tirion uses.

The design follows Omega's cookbooks
[39 · crash-safe workflow](https://github.com/future-agi/omega/tree/main/examples/cookbook/39-crash-safe-workflow)
and
[41 · nightly scheduled agent](https://github.com/future-agi/omega/tree/main/examples/cookbook/41-nightly-scheduled-agent).

## Tools

| Tool | Role |
| ---- | ---- |
| [Tirion](https://github.com/Yash-Padiya/Nightshift-moment-migrator) | Main AI coding tool — makes every code change, headless, one file per invocation. |
| [SonarQube Cloud](https://sonarcloud.io) | Static analysis and the quality gate that each migration PR must pass. |
| Omega (`@future-agi` packages only) | `omega-core` workflow, `omega-sdk` agents and tools, `omega-memory` lessons. |

## Other AI tools used

Required by the hackathon rules — every AI tool used on this project:

- Tirion — all repository code changes.
- Claude (`claude-sonnet-5-5`) — the model Tirion used to build the agents.
- TODO: list any other AI tool used (model, assistant, or service) before submission.

## Prerequisites

- **Node 24.24+** (see `.nvmrc`). The agents run on 22.18+, but Ghost's tests need more.
- **pnpm 12.29.0**, the version Ghost pins: `npm install -g pnpm@12.29.0`
- **Tirion**, signed in to a model provider and able to run `tirion --prompt`
- **GitHub CLI (`gh`)**, and `git push` access to your Ghost fork
- **SonarQube Cloud** analysing pull requests on the fork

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
The agents branch from the clone's local `main`, so update it before a run.

## Configuration

| Variable | Default | What it does |
| -------- | ------- | ------------ |
| `GH_TOKEN` | *(empty — secret)* | Used by `gh` to open PRs. Empty uses your `gh` login. |
| `GHOST_FORK_REPO` | `Yash-Padiya/TryGhost-Ghost` | The only repository PRs may target. `TryGhost/Ghost` is refused. |
| `GHOST_BASE_BRANCH` | `main` | Branch to read and to open PRs against. |
| `GHOST_REPO_PATH` | `../TryGhost-Ghost` | Local clone of the fork. |
| `GHOST_PACKAGE_DIR` | `ghost` | Folder in that clone with Ghost's `package.json` and `test/`. |
| `MIGRATION_SCOPE` | `ghost/core/server` | Subtree to migrate. |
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
| `STATE_DIR` | `.state` | Progress, checkpoints, lessons and the worktree. |

## Running it

```bash
npm start        # run now
npm run tick     # run only if tonight's run (due 02:00 UTC) has not happened
npm run report   # print the status of every file seen so far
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
Commit these; `.state/` stays local. To retry a `needs-human` file, delete its entry from
`.state/progress.json`.

## Pull-the-plug test

1. Start `npm start` with `DRY_RUN=false`.
2. When the log shows `check.started`, run `kill -9` on the `node src/index.js run` process.
3. Run `npm start` again.

The new log shows `run.resumed` with `next: ["check"]`, and the Fixer does not run again. A step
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

- SonarQube Cloud project: TODO
- Demo video: TODO
- Team: TODO
