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
- A failed check is stored with `omega-memory` and given to the Fixer on the next attempt.
- PRs are never merged automatically.
