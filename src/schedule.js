// A daily schedule kept on disk, in the manner of cookbook 41: cron fires `tick` often, and the
// night runs once per day. lastRunAt moves only after a run that was not blocked.
import { join } from "node:path";
import { readJson, writeJson } from "./files.js";

const DAY_MS = 86_400_000;
const HOUR_UTC = 2;

export function latestDue(now) {
  const due = new Date(now);
  due.setUTCHours(HOUR_UTC, 0, 0, 0);
  return due.getTime() > now.getTime() ? new Date(due.getTime() - DAY_MS) : due;
}

export async function tick(config, runNight, now = new Date()) {
  const path = join(config.stateDir, config.dryRun ? "schedule.dry-run.json" : "schedule.json");
  const due = latestDue(now);
  const lastRunAt = readJson(path)?.lastRunAt;
  if (lastRunAt && Date.parse(lastRunAt) >= due.getTime()) return { ran: false, lastRunAt };
  const result = await runNight(config);
  if (!result.blocked) writeJson(path, { lastRunAt: due.toISOString() });
  return { ran: true, result };
}
