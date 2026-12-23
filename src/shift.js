// One shift: batch after batch until the time is up or no file is left, then the morning report.
// The shift is kept on disk, so a restarted process carries on with the same one.
// Its length counts working time only: a restart moves the deadline on by the time the process was down.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createReportTeam } from "./agents.js";
import { readJson, writeJson } from "./files.js";
import { createRunLog, progressPath, runNight } from "./night.js";
import { morningReport, shiftDetails } from "./report.js";

const HEARTBEAT_MS = 60_000;

export const shiftPath = (config) => join(config.stateDir, config.dryRun ? "shift.dry-run.json" : "shift.json");

export function openShift(config, log, now) {
  const saved = readJson(shiftPath(config));
  if (saved && !saved.finished) {
    const stoppedAt = saved.lastSeenAt ?? saved.startedAt;
    const downMs = Math.max(0, now.getTime() - Date.parse(stoppedAt));
    saved.interruptions.push({ stoppedAt, resumedAt: now.toISOString() });
    saved.deadline = new Date(Date.parse(saved.deadline) + downMs).toISOString();
    log("shift.resumed", { shift: saved.id, stoppedAt, deadline: saved.deadline });
    return saved;
  }
  // A new dry run starts from nothing, so it lists the files again.
  if (config.dryRun) writeJson(progressPath(config), { files: {} });
  const shift = {
    id: now.toISOString().replaceAll(/[:.]/g, "-"),
    startedAt: now.toISOString(),
    deadline: new Date(now.getTime() + config.shiftMs).toISOString(),
    interruptions: [],
    finished: false,
  };
  log("shift.started", { shift: shift.id, deadline: shift.deadline, dryRun: config.dryRun });
  return shift;
}

// Returns why the shift ended.
async function work(config, shift, options) {
  const deadline = Date.parse(shift.deadline);
  while (Date.now() < deadline) {
    const result = await runNight(config, { ...options, deadline });
    if (result.files.length === 0) {
      // The shift keeps its hours: it looks again after a wait, in case a file comes back on the
      // base branch, until its time is up.
      const waitMs = Math.max(0, Math.min(config.blockedWaitMs, deadline - Date.now()));
      shift.idleSince ??= new Date().toISOString();
      options.log("shift.idle", { waitMs, reason: "no file left to migrate" });
      await sleep(waitMs);
      continue;
    }
    shift.idleSince = undefined;
    if (result.blocked) {
      // Wait out an outage or a broken setup; the shift does not give up before its time.
      const waitMs = Math.max(0, Math.min(config.blockedWaitMs, deadline - Date.now()));
      shift.lastBlocked = result.reason;
      options.log("shift.waiting", { waitMs, reason: result.reason });
      await sleep(waitMs);
    }
  }
  return "the shift's time was up";
}

export async function runShift(config, { publish, merge, send, now = () => new Date() } = {}) {
  const log = createRunLog(config);
  const shift = openShift(config, log, now());
  const save = () => {
    shift.lastSeenAt = now().toISOString();
    writeJson(shiftPath(config), shift);
  };
  save();
  const heartbeat = setInterval(save, HEARTBEAT_MS);
  try {
    shift.ended = await work(config, shift, { log, publish, merge });
    const message = log.redact(await morningReport(config, shift, now()));
    const details = log.redact(await shiftDetails(config, shift, now()));
    const report = join(config.runsDir, `shift-${shift.id}.md`);
    writeFileSync(report, `${message}\n\n${details}\n`);
    log("shift.report", { report });

    const { workflow, runner } = createReportTeam({ config, shiftId: shift.id, message, log, send });
    const run = await runner.run(workflow, { input: { shift: shift.id } });
    const delivery = run.status === "succeeded" ? JSON.parse(run.output.content) : { sent: false, reason: run.status };
    shift.finished = true;
    save();
    return { shift, report, message, delivery, log: log.file };
  } finally {
    clearInterval(heartbeat);
  }
}
