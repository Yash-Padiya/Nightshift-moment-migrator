# Plan

Chore: migrate `ghost/core/server` from `moment` to Luxon, one file at a time.

| Agent | Tool | Does |
| ----- | ---- | ---- |
| Fixer | `fix_file` | Runs headless Tirion on one file in a dedicated git worktree and commits the change. |
| Reviewer | `review_file` | Runs the file's unit tests, type check and boundary lint, a read-only Tirion review, then opens the PR and reads the SonarQube quality gate. |
| Merger | `merge_pr` | Squash-merges the PR, pinned to the tested commit, when `AUTO_MERGE=true`. |
| Scribe | `publish_log` | Commits and pushes `runs/`. |
| Reporter | `send_report` | Sends the short morning report at the end of the shift. |

- One Omega workflow per attempt: `input -> fixer -> reviewer -> merger -> scribe -> final`.
- In `ghost/core/server/services`, Ghost forbids Luxon: those files move to plain `Date` and `#support/time`.
- Every checkpoint is written to `STATE_DIR` (cookbook 39); a restart resumes from it.
- `tick` runs the night once per day after 02:00 UTC (cookbook 41). It does not use the `omega`
  worker, which cannot run local tool code.
- Both tools are safe to repeat, because a tool step that was running at a crash runs again.
- Temporary errors are retried. A file that still errors is set aside and the night moves on; a
  broken environment or lasting outage stops the night. Neither uses an attempt.
- A failed check is stored with `omega-memory` and given to the Fixer on the next attempt.
- With `AUTO_MERGE=true` (the default), a PR is merged into the fork only when its unit tests and quality gate
  passed on the same commit. With `false`, a person merges.
