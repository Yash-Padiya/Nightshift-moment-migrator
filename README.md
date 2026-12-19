# Night Shift Moment Migrator

A team of Omega agents runs overnight and migrates the Ghost blogging platform's server code
(`ghost/core/server` in my fork [`Yash-Padiya/TryGhost`](https://github.com/Yash-Padiya/TryGhost-Ghost
)) from
`moment`/`moment-timezone` to [Luxon](https://moment.github.io/luxon/), one file at a time.
Tirion makes each code change, SonarQube Cloud checks it, and nothing is merged unless that
file's unit tests and the SonarQube quality gate pass. Every step is logged with a timestamp in
`runs/`, and progress is saved to disk so a killed process resumes from its last completed step.

## Why

`moment` is in maintenance mode: its maintainers have declared it a legacy project and recommend
modern alternatives for new work. Ghost already agrees — Ghost's own
`ghost/core/server/overrides.js` states that the switch to Luxon is in progress. The migration is
mechanical, repetitive, and easy to get subtly wrong (timezones, DST, formatting tokens), which
makes it exactly the kind of work worth handing to a supervised agent team overnight instead of
doing it by hand file by file.

## How it works

1. **Scout** lists the files under `MIGRATION_SCOPE` that still import `moment` or
   `moment-timezone`, and picks the next one that is not already done or marked `needs-human`.
2. **Fixer** runs Tirion headless on **one** file: rewrite that file's date handling to Luxon,
   touch nothing else, open a PR against `GHOST_BASE_BRANCH` in `GHOST_FORK_REPO`.
3. **Checker** runs that file's unit tests and reads the SonarQube Cloud quality gate on the PR.
   Both must pass; otherwise the attempt is recorded as failed and the file goes back to Fixer
   until `MAX_ATTEMPTS` is reached.
4. **Reporter** writes the morning report from the run log: what was migrated, what failed, what
   needs a human.

TODO: architecture diagram.

## Tools

| Tool | Role |
| ---- | ---- |
| [Tirion](https://github.com/Yash-Padiya/Nightshift-moment-migrator) | Main AI coding tool — makes every code change, headless, one file per invocation. |
| [SonarQube Cloud](https://sonarcloud.io) | Static analysis and the quality gate that each migration PR must pass. |
| Omega (`@future-agi` packages only) | Agent orchestration, tracing, and observability for the overnight run. |

## Other AI tools used

Required by the hackathon rules — every AI tool used on this project:

- Tirion — all repository code changes, including this scaffold.
- TODO: list any other AI tool used (model, assistant, or service) before submission.

## Prerequisites

- **Node 24.24+** (see `.nvmrc`)
- **pnpm** via corepack — `corepack enable && corepack prepare pnpm@latest --activate`
- **Tirion**, installed and able to run headless
- **GitHub CLI (`gh`)**, authenticated against the account that owns the Ghost fork

## Setup

Clone this repository and your Ghost fork **side by side**:

```bash
git clone https://github.com/Yash-Padiya/Nightshift-moment-migrator.git
git clone https://github.com/Yash-Padiya/TryGhost-Ghost.git
```

```
parent-directory/
├── Nightshift-moment-migrator/   # this repo — the agents
└── Ghost/                        # the fork whose server code gets migrated
```

Then copy the example environment file and fill it in:

```bash
cd Nightshift-moment-migrator
cp .env.example .env
```

`.env` is git-ignored and must never be committed.

## Configuration

Every variable in `.env.example`:

| Variable | Default in `.env.example` | What it does |
| -------- | ------------------------- | ------------ |
| `LLM_KEY` | *(empty — secret)* | API key for the LLM that powers Tirion's headless code changes. |
| `GH_TOKEN` | *(empty — secret)* | GitHub token used to push branches and open PRs on the Ghost fork. |
| `GHOST_FORK_REPO` | `Yash-Padiya/Ghost` | The only repository migration PRs may target. |
| `GHOST_BASE_BRANCH` | `main` | Branch in the fork that migration PRs are opened against. |
| `GHOST_REPO_PATH` | *(empty)* | Path to the local clone of the Ghost fork, e.g. `../Ghost`. |
| `MIGRATION_SCOPE` | `ghost/core/server` | Subtree of the Ghost repo that is in scope for the migration. |
| `SONAR_TOKEN` | *(empty — secret)* | SonarQube Cloud token used to read analyses and quality gates. |
| `SONAR_REGION` | `eu` | SonarQube Cloud region the organization lives in. |
| `SONAR_HOST_URL` | `https://sonarcloud.io` | SonarQube Cloud API base URL. |
| `SONAR_ORGANIZATION` | *(empty)* | SonarQube Cloud organization key. |
| `SONAR_GHOST_PROJECT_KEY` | *(empty)* | SonarQube project key for the Ghost fork — the code being migrated. |
| `SONAR_AGENTS_PROJECT_KEY` | *(empty)* | SonarQube project key for this agents repository. |
| `MAX_ATTEMPTS` | `3` | How many times one file may be retried before it is marked `needs-human` and skipped. |
| `TIRION_TIMEOUT_SECONDS` | `900` | Seconds to wait for one headless Tirion run on one file. |
| `SONAR_GATE_TIMEOUT_SECONDS` | `900` | Seconds to wait for the quality gate to report on a PR. |
| `DRY_RUN` | `true` | When true, agents plan and log but never push, open PRs, or merge. |
| `RUNS_DIR` | `runs` | Directory the per-run JSONL logs are written to. |
| `STATE_DIR` | `.state` | Directory the resumable progress state is written to. |
| `OMEGA_TRACE_FILE` | *(empty)* | Optional path for the Omega trace file; empty disables file tracing. |

## Running it

TODO — the agent team is not built yet.

## Morning report

TODO — what the Reporter produces and where it is written.

## Pull-the-plug test

TODO — kill the process mid-run, restart it, and document the expected behaviour: the run resumes
from the last completed step recorded in `STATE_DIR`, no file is migrated twice, and the run log
in `runs/` shows the interruption and the resume.

## Safety rules

- PRs go **only** to `Yash-Padiya/TryGhost-Ghost`, never to any other upstream.
- Nothing is merged on red tests or a failing SonarQube quality gate.
- After `MAX_ATTEMPTS` failed attempts, a file is marked `needs-human` and skipped; the run moves
  on to the next file instead of retrying forever.
- Secrets are never written to logs — `LLM_KEY`, `GH_TOKEN`, and `SONAR_TOKEN` are redacted
  before any line reaches `runs/`.
- One file per PR, so every change stays reviewable and revertible on its own.

## Links

- SonarQube Cloud project: TODO
- Demo video: TODO
- Team: TODO
