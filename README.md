# NightShift Moment Migrator

> Overnight agents that move [Ghost](https://github.com/TryGhost/Ghost)'s Node.js server code from **moment** to **Luxon**, one file at a time, while you sleep. Each change is tested and scanned before it is kept.

Built for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift) (Dec 17–23, 2026) with **Tirion** (Sonar's coding agent), **Omega** (Future AGI's agent framework) and **SonarQube Cloud**.

| | |
|---|---|
| **Target repo** | [Yash-Padiya/TryGhost-Ghost](https://github.com/Yash-Padiya/TryGhost-Ghost) (fork of `TryGhost/Ghost`, MIT) |
| **SonarQube Cloud** | `TODO: add project link` (quality gate: passing on `main`) |
| **Demo video (≤ 3 min)** | `TODO: add link` |
| **Overnight run log** | [`runs/`](runs/) |
| **Morning report** | [`runs/<date>/MORNING_REPORT.md`](runs/) |

---

## Why this chore

`moment` has been in maintenance mode since 2020. It is large and mutable, and its own maintainers recommend moving off it. Ghost is already switching to Luxon (`luxon@3.7.2` is a dependency), but the work is slow and repetitive:

- **About 52 non-test files** in `ghost/core` still `require('moment')` or `moment-timezone`, mostly in `services/stats`, `services/members`, `models/base` and `api/endpoints`.
- **5 files** have already been migrated, so the target style is known.
- The **25 unit-test files** that cover the moment-based code (729 tests) run in about **10 seconds**, so every change can be checked quickly.

At roughly 10 minutes per file, including tests and a Sonar scan, that's a full night of work. It's the kind of chore a real team would leave running overnight: each step is small, easy to check and easy to roll back.

### Why not Python?

We first looked at SonarQube rule **S6903** (`datetime.utcnow()` / `utcfromtimestamp()`). Out of 13 Python repos we checked, most had already fixed it (Celery, dbt, MLflow, Warehouse, Flagsmith). The best remaining one, Apache Superset, had only about 24 files and a 485 MB repo with a heavy test setup, and the rest had 10–18 files each. That's not enough work for a 6-hour unattended run.

---

## What the agents do

The agents run on **Omega**. Each one has a single job and passes its result to the next through saved state on disk.

```
                ┌───────────────┐
                │   Scout        │  finds moment usages, ranks files, writes queue.json
                └──────┬────────┘
                       ▼
   ┌──────────────────────────────────────────────────────┐
   │  per-file loop (one file = one job)                  │
   │                                                      │
   │  ┌────────────┐   ┌────────────┐   ┌──────────────┐  │
   │  │ Migrator   │──▶│ Verifier   │──▶│ Sonar Gate   │  │
   │  │ rewrite    │   │ lint+tests │   │ scan new code│  │
   │  └─────▲──────┘   └─────┬──────┘   └──────┬───────┘  │
   │        │   fail (≤3 tries, with errors)   │          │
   │        └──────────────────────────────────┘          │
   │                       │ pass                         │
   │                       ▼                              │
   │                ┌────────────┐                        │
   │                │ Committer  │  commit on branch, checkpoint
   │                └────────────┘                        │
   └──────────────────────┬───────────────────────────────┘
                          ▼
                 ┌────────────────┐
                 │   Reporter     │  writes MORNING_REPORT.md
                 └────────────────┘
```

| Agent | Role | Input → Output |
|---|---|---|
| **Scout** | Finds every `moment`/`moment-timezone` import in `ghost/core`, maps each file to the tests that cover it, and ranks files so simple ones come first. | Ghost repo → `state/queue.json` |
| **Migrator** | Rewrites one file from moment to Luxon, following the 5 files Ghost has already migrated. Keeps behaviour the same: timezones, `startOf`/`endOf`, formatting tokens, and keeping values immutable. | file + failure notes → patch |
| **Verifier** | Runs ESLint and the matching unit tests for the file. If they fail, the errors go back to the Migrator. | patch → pass / fail + logs |
| **Sonar Gate** | Runs a SonarQube scan on the changed code and rejects the patch if it adds new issues (bugs, code smells, security hotspots). | patch → pass / fail + issues |
| **Committer** | Commits each passing file separately on a `nightshift/moment-to-luxon` branch and saves a checkpoint. | approved patch → commit SHA |
| **Reporter** | Turns the night's state and logs into a short, honest handover. | state + logs → `MORNING_REPORT.md` |

**Guardrails**

- **The run never stops to ask a question.** If a file still fails after 3 attempts, it is marked `skipped` with the reason, the file is reset, and the run moves on.
- **Behaviour must stay the same.** Changes to existing tests are not allowed. A patch passes only if the existing tests pass unchanged.
- **Every file gets its own commit.** Each commit can be reviewed or reverted without touching the others.
- **Nothing is pushed to upstream Ghost.** All work stays in our fork.

---

## Surviving a restart (the pull-the-plug test)

Every step writes its result to `state/` **before** moving to the next step:

```
state/
├── queue.json          # every file and its status: pending | in_progress | done | skipped
├── current.json        # active file, step (migrate|verify|sonar|commit), attempt number
└── attempts/<file>.json# patches, test output and Sonar findings for each attempt
```

When the program starts it:

1. Loads `queue.json` and skips every file marked `done` or `skipped`.
2. If a file is still `in_progress`, it checks the Ghost working tree. Changes that were never committed are thrown away (`git checkout -- <file>`), and work restarts at the last **completed** step for that file.
3. Checks that the latest commit on the branch matches the last `done` entry, so no file is committed twice.

Close the terminal at any point, run it again, and it picks up where it stopped. Finished work is not repeated.

---

## How Tirion and SonarQube were used

- **Tirion was our main build tool.** We used it to build this agent repo: the Omega agent definitions, the state machine, the test runner wrapper and the report generator. See the demo video.
- **SonarQube Cloud is connected to this repo**, and the quality gate passes on `main`. Issues it found while we were building were fixed with Tirion.
- **SonarQube is part of the agent loop too.** The Sonar Gate agent scans every migrated Ghost file, so a patch that passes tests but adds a code smell is sent back to the Migrator with Sonar's findings.

---

## Run it yourself

### Prerequisites

- Node.js **22+** and `pnpm` (to run the Ghost tests)
- Python / runtime required by **Omega** (see Omega's install guide)
- A SonarQube Cloud token
- An LLM API key, or a local model through Ollama / LM Studio

### Setup

```bash
# 1. Put both repos side by side
mkdir NightShift && cd NightShift
git clone https://github.com/Yash-Padiya/Nightshift-moment-migrator.git agents
git clone https://github.com/Yash-Padiya/TryGhost-Ghost.git ghost

# 2. Install Ghost dependencies
cd ghost && pnpm install && cd ..

# 3. Install the agents
cd agents
# TODO: exact install command, e.g. pip install -r requirements.txt / pnpm install

# 4. Configure
cp .env.example .env   # then fill in the values below
```

| Variable | Purpose |
|---|---|
| `GHOST_REPO_PATH` | Path to the Ghost fork (default `../ghost`) |
| `LLM_API_KEY` / `LLM_BASE_URL` | The model the agents use |
| `SONAR_TOKEN` | SonarQube Cloud token for the Sonar Gate agent |
| `SONAR_ORG` / `SONAR_PROJECT_KEY` | SonarQube Cloud project to scan |
| `MAX_ATTEMPTS` | Attempts per file before it is skipped (default `3`) |

### Run

```bash
# TODO: final command
<run command>            # start, or resume, the overnight run
<run command> --status   # show progress from state/
<run command> --report   # regenerate the morning report
```

Logs (with timestamps) go to `runs/<YYYY-MM-DD>/run.log`, and the morning report to `runs/<YYYY-MM-DD>/MORNING_REPORT.md`.

---

## Results

> Filled in after the overnight run.

| Metric | Value |
|---|---|
| Unattended run time | `TODO` |
| Files migrated (tests and Sonar passing) | `TODO` / 52 |
| Files skipped (with reasons) | `TODO` |
| Restarts survived | `TODO` |
| New Sonar issues added | `TODO` (target: 0) |
| Ghost unit tests passing | `TODO` / 729 |

Migrated branch: `TODO: link to nightshift/moment-to-luxon in the fork`

---

## Repository layout

```
agents/
├── README.md
├── .env.example
├── src/            # Omega agents, state machine, tools (git, tests, sonar)
├── state/          # checkpoints (git-ignored)
└── runs/           # timestamped logs + morning reports from real runs
```

---

## AI tools used

As the rules require, here is every AI tool we used:

- **Tirion** (Sonar): main build tool
- **Omega** (Future AGI): agent framework
- **SonarQube Cloud**: code quality gate for this repo and for every migrated file
- **Claude Code** (Anthropic): helped draft documentation (this README)
- **LLM used by the agents at runtime:** `TODO: model name`

---

## Team

| Name | GitHub |
|---|---|
| Yash Padiya | [@Yash-Padiya](https://github.com/Yash-Padiya) |
| `TODO` | `TODO` |
| `TODO` | `TODO` |

## License

MIT. Ghost is © Ghost Foundation, also under the MIT license. This repo has no Ghost source code. It only runs agents against our fork.
