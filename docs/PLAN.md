# Plan

Chore: migrate `ghost/core/server` from `moment` to Luxon, one file at a time.

| Agent | Tool | Does |
| ----- | ---- | ---- |
| Fixer | `fix_file` | Runs headless Tirion on one file in a dedicated git worktree and commits the change. |
| Checker | `check_file` | Runs the file's unit tests, opens the PR, reads the SonarQube quality gate. |

- One Omega workflow per attempt: `input -> fix -> check -> final`.
- Every checkpoint is written to `STATE_DIR` (cookbook 39); a restart resumes from it.
- `tick` runs the night once per day after 02:00 UTC (cookbook 41). It does not use the `omega`
  worker, which cannot run local tool code.
- Both tools are safe to repeat, because a tool step that was running at a crash runs again.
- Temporary errors are retried. A file that still errors is set aside and the night moves on; a
  broken environment or lasting outage stops the night. Neither uses an attempt.
- A failed check is stored with `omega-memory` and given to the Fixer on the next attempt.
- With `AUTO_MERGE=true` (the default), a PR is merged into the fork only when its unit tests and quality gate
  passed on the same commit. With `false`, a person merges.
