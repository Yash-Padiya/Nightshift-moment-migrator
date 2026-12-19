import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export function createLog(runsDir, secrets = [], now = () => new Date()) {
  mkdirSync(runsDir, { recursive: true });
  const runId = `${now().toISOString().replaceAll(/[:.]/g, "-")}-${process.pid}`;
  const file = join(runsDir, `${runId}.jsonl`);
  const known = secrets.filter(Boolean);

  const redact = (line) => known.reduce((text, secret) => text.replaceAll(secret, "[redacted]"), line);

  const log = (step, details = {}) => {
    const line = redact(JSON.stringify({ time: now().toISOString(), step, ...details }));
    appendFileSync(file, `${line}\n`);
  };
  log.runId = runId;
  log.file = file;
  log.redact = redact;
  return log;
}
