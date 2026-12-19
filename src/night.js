// One night's run: pick files, run the team on each, and keep progress on disk.
import { mkdirSync, openSync, closeSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createTeam } from "./agents.js";
import { readJson, slugFor, writeJson } from "./files.js";
import { scout } from "./ghost.js";
import { createLog } from "./log.js";
import { killOrphan } from "./process.js";
import { publishAndGate } from "./publish.js";
import { writeReport } from "./report.js";

export const progressPath = (config) => join(config.stateDir, config.dryRun ? "progress.dry-run.json" : "progress.json");
const checkpointPath = (config, file) => join(config.stateDir, "checkpoints", `${slugFor(file)}.json`);

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Two nights at once would share one worktree, so only one process may hold the lock.
function lock(config) {
  mkdirSync(config.stateDir, { recursive: true });
  const path = join(config.stateDir, "lock");
  try {
    const handle = openSync(path, "wx");
    writeSync(handle, String(process.pid));
    closeSync(handle);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const owner = Number(readFileSync(path, "utf8"));
    if (owner && isRunning(owner)) throw new Error(`Another run (process ${owner}) is still working`);
    writeFileSync(path, String(process.pid));
  }
  return () => rmSync(path, { force: true });
}

function parseVerdict(run) {
  if (run.status !== "succeeded") return { verdict: "blocked", reason: `Workflow ${run.status}` };
  try {
    return JSON.parse(run.output.content);
  } catch {
    return { verdict: "blocked", reason: "The Checker returned no verdict" };
  }
}

async function runAttempt(context, job) {
  const { config, log, publish } = context;
  const saved = readJson(checkpointPath(config, job.file));
  const { workflow, runner } = createTeam({
    config,
    job,
    log,
    publish,
    onEvent: (event) => log(event.kind, { ...job, node: event.nodeId, superstep: event.superstep }),
    onCheckpoint: (checkpoint) => writeJson(checkpointPath(config, job.file), { attempt: job.attempt, checkpoint }),
  });

  if (saved?.attempt === job.attempt && saved.checkpoint.nextNodeIds.length > 0) {
    log("run.resumed", { ...job, next: saved.checkpoint.nextNodeIds });
    const { checkpoint } = saved;
    try {
      return parseVerdict(await runner.resume(workflow, { input: checkpoint.state.input }, { checkpoint }));
    } catch (error) {
      log("resume.rejected", { ...job, reason: error.message });
    }
  }
  return parseVerdict(await runner.run(workflow, { input: { file: job.file, attempt: job.attempt } }));
}

function nextStatus(verdict, attempts, maxAttempts) {
  if (verdict === "pass") return "done";
  if (verdict === "planned") return "planned";
  if (verdict === "skip" || attempts >= maxAttempts) return "needs-human";
  return "in-progress";
}

// Returns false when something outside the file is broken, which ends the night.
async function handleFile(context, progress, file) {
  const { config, log } = context;
  const entry = progress.files[file] ?? { status: "in-progress", attempts: 0 };
  progress.files[file] = entry;
  do {
    entry.status = "in-progress";
    writeJson(progressPath(config), progress);
    const job = { file, attempt: entry.attempts + 1 };
    const outcome = await runAttempt(context, job);
    if (outcome.verdict === "blocked") {
      entry.reason = outcome.reason;
      writeJson(progressPath(config), progress);
      rmSync(checkpointPath(config, file), { force: true });
      log("run.blocked", { ...job, reason: outcome.reason });
      return false;
    }
    entry.attempts = job.attempt;
    entry.status = nextStatus(outcome.verdict, entry.attempts, config.maxAttempts);
    entry.reason = outcome.reason;
    entry.pr = outcome.pr ?? entry.pr;
    writeJson(progressPath(config), progress);
    rmSync(checkpointPath(config, file), { force: true });
    log("file.updated", { file, ...entry });
  } while (entry.status === "in-progress");
  return true;
}

async function chooseFiles(config, progress) {
  const unfinished = Object.keys(progress.files).filter((file) => progress.files[file].status === "in-progress");
  const fresh = (await scout(config)).filter((file) => {
    const status = progress.files[file]?.status;
    return status !== "done" && status !== "needs-human" && !unfinished.includes(file);
  });
  return [...unfinished, ...fresh].slice(0, config.maxFiles);
}

export async function runNight(config, { publish = publishAndGate } = {}) {
  const unlock = lock(config);
  try {
    const log = createLog(config.runsDir, [config.ghToken, config.sonarToken]);
    log("night.started", { dryRun: config.dryRun });
    if (killOrphan(join(config.stateDir, "child.json"))) log("orphan.killed");
    const progress = readJson(progressPath(config)) ?? { files: {} };
    const files = await chooseFiles(config, progress);
    log("scout.finished", { files });

    let blocked = false;
    for (const file of files) {
      blocked = !(await handleFile({ config, log, publish }, progress, file));
      if (blocked) break;
    }
    const report = writeReport(config, log, files, progress);
    log("night.finished", { blocked, report });
    return { blocked, files, progress, log: log.file, report };
  } finally {
    unlock();
  }
}
