# Run logs

Every run writes its logs here, and the Scribe commits them. They are the record of what the agents
did while nobody was watching. Secrets and token-shaped strings are redacted before a line is written.

## Files

| File | What it is |
| ---- | ---------- |
| `<start-time>-<pid>.jsonl` | One line per step of one run (one batch of files). |
| `report-<start-time>-<pid>.md` | Each file's status at the end of that run. |
| `shift-<start-time>.md` | The morning report of a shift, followed by its details: each agent's part, every file and every Tirion run. |
| `live-shift-console.txt` | The console output of a live shift, when it is started with `tee`. |

`<start-time>` is the UTC start time in ISO 8601 form, with `:` and `.` replaced by `-`.

## Line format

[JSON Lines](https://jsonlines.org/): one JSON object per line. Every line has:

| Field | Description |
| ----- | ----------- |
| `time` | ISO 8601 timestamp in UTC. |
| `step` | What happened, for example `shift.started`, `scout.finished`, `fix.started`, `review.code`, `merge.finished`, `file.updated`, `run.resumed`, `night.finished`. |

Most lines also carry `file` and `attempt`. Workflow lines add `node` (`fixer`, `reviewer`, `merger`,
`scribe`) and `superstep`; `*.finished` lines add the step's outcome (`verdict`, `reason`, `pr`,
`gate`, `merged`).

## Example

```jsonl
{"time":"2026-12-22T16:18:49.866Z","step":"shift.started","shift":"2026-12-22T16-18-49-865Z","deadline":"2026-12-22T16:28:49.865Z","dryRun":false}
{"time":"2026-12-22T16:19:12.101Z","step":"fix.started","file":"ghost/core/server/services/email-service/newsletter-email-event-storage.js","attempt":1}
{"time":"2026-12-22T16:25:40.512Z","step":"merge.finished","file":"ghost/core/server/services/email-service/newsletter-email-event-storage.js","attempt":1,"verdict":"pass","gate":"passed","merged":true}
```
