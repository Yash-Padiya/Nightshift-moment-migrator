# Run logs

Every overnight run writes exactly one log file in this directory. The files are committed —
they are the record of what the agents did while nobody was watching.

## File naming

```
runs/<ISO-start-time>.jsonl
```

`<ISO-start-time>` is the UTC timestamp at which the run started, in ISO 8601 form with the
colons replaced by dashes so the name is valid on every filesystem, for example:

```
runs/2026-12-18T22-30-05Z.jsonl
```

## Line format

The format is [JSON Lines](https://jsonlines.org/): one JSON object per line, no wrapping array,
no trailing commas. Every line has the same fields.

| Field     | Type            | Description |
| --------- | --------------- | ----------- |
| `ts`      | string          | ISO 8601 timestamp in UTC, e.g. `2026-12-18T22:30:05.412Z`. |
| `run_id`  | string          | Identifier of the run; identical on every line of one file. |
| `agent`   | string          | Which agent emitted the line: `scout`, `fixer`, `checker`, or `reporter`. |
| `step`    | string          | The step being logged, e.g. `scan_scope`, `tirion_edit`, `unit_tests`, `quality_gate`. |
| `file`    | string \| null  | Path of the Ghost source file the step concerns, relative to the Ghost repo root; `null` for run-level steps. |
| `status`  | string          | Outcome: `started`, `ok`, `failed`, `skipped`, or `needs-human`. |
| `attempt` | number          | 1-based attempt counter for this file; capped by `MAX_ATTEMPTS`. |
| `details` | object          | Free-form, step-specific detail (test counts, gate status, PR number, error message). |

## Example

```jsonl
{"ts":"2026-12-18T22:30:05.412Z","run_id":"2026-12-18T22-30-05Z","agent":"scout","step":"scan_scope","file":null,"status":"ok","attempt":1,"details":{"candidates":37}}
{"ts":"2026-12-18T22:30:11.004Z","run_id":"2026-12-18T22-30-05Z","agent":"fixer","step":"tirion_edit","file":"ghost/core/server/services/url/UrlGenerator.js","status":"started","attempt":1,"details":{}}
{"ts":"2026-12-18T22:34:48.900Z","run_id":"2026-12-18T22-30-05Z","agent":"checker","step":"quality_gate","file":"ghost/core/server/services/url/UrlGenerator.js","status":"failed","attempt":1,"details":{"gate":"ERROR","pr":12}}
```

## Rules

- **Secrets must never appear in logs.** No token, API key, or `Authorization` header value is
  ever written to a log line — not in `details`, not in a captured command line, not in an error
  message. Values coming from `LLM_KEY`, `GH_TOKEN`, and `SONAR_TOKEN` are redacted before a line
  is written.
- Lines are append-only; a step is never rewritten after the fact.
- The log is the source of truth for the morning report, so every step an agent takes gets a line.
