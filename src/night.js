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

// This many files failing in a row points at something broken that was not recognised.
const MAX_ERRORS_IN_A_ROW = 3;

const secrets = (config) => [config.ghToken, config.sonarToken, config.discordWebhook];
export const createRunLog = (config) => createLog(config.runsDir, secrets(config));

export const progressPath = (config) => join(config.stateDir, config.dryRun ? "progress.dry-run.json" : "progress.json");
// A dry run keeps its own checkpoints, so one left behind can never be resumed by a live run.
const checkpointPath = (config, file) =>
  join(config.stateDir, config.dryRun ? "checkpoints.dry-run" : "checkpoints", `${slugFor(file)}.json`);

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
  if (run.status !== "succeeded") return { verdict: "error", reason: `Workflow ${run.status}` };
  try {
    return JSON.parse(run.output.content);
  } catch {
    return { verdict: "error", reason: "The team returned no verdict" };
  }
}

async function runAttempt(context, job) {
  const { config, log, publish, merge } = context;
  const saved = readJson(checkpointPath(config, job.file));
  const { workflow, runner } = createTeam({
    config,
    job,
    log,
    publish,
    merge,
    deadline: context.deadline,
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

// A file that could not be checked goes to the back of the queue, with no attempt used. Errors of its
// own are counted, so it cannot come back for ever.
function setAside({ config, log }, progress, job, { verdict, reason }) {
  const entry = progress.files[job.file];
  entry.status = "deferred";
  entry.reason = reason;
  entry.updatedAt = new Date().toISOString();
  if (verdict === "error") {
    entry.errors = (entry.errors ?? 0) + 1;
    if (entry.errors >= config.maxAttempts) entry.status = "needs-human";
  }
  writeJson(progressPath(config), progress);
  rmSync(checkpointPath(config, job.file), { force: true });
  log(verdict === "error" ? "file.deferred" : "run.blocked", { ...job, status: entry.status, reason });
}

// Returns the last verdict: `blocked` ends the night, `error` counts towards ending it.
async function handleFile(context, progress, file) {
  const { config, log } = context;
  const entry = progress.files[file] ?? { status: "in-progress", attempts: 0 };
  progress.files[file] = entry;
  let outcome;
  do {
    entry.status = "in-progress";
    writeJson(progressPath(config), progress);
    const job = { file, attempt: entry.attempts + 1 };
    outcome = await runAttempt(context, job);
    if (outcome.verdict === "blocked" || outcome.verdict === "error") {
      setAside(context, progress, job, outcome);
      return outcome.verdict;
    }
    entry.attempts = job.attempt;
    entry.status = nextStatus(outcome.verdict, entry.attempts, config.maxAttempts);
    entry.reason = outcome.reason;
    entry.pr = outcome.pr ?? entry.pr;
    entry.merged = outcome.merged ?? entry.merged;
    entry.gate = outcome.gate ?? entry.gate;
    if (outcome.gate === "failed") entry.gateFailures = (entry.gateFailures ?? 0) + 1;
    entry.updatedAt = new Date().toISOString();
    writeJson(progressPath(config), progress);
    rmSync(checkpointPath(config, file), { force: true });
    log("file.updated", { file, ...entry });
  } while (entry.status === "in-progress");
  return outcome.verdict;
}

async function chooseFiles(config, progress) {
  const statusOf = (file) => progress.files[file]?.status;
  const unfinished = Object.keys(progress.files).filter((file) => statusOf(file) === "in-progress");
  const settled = ["done", "needs-human", "in-progress", "planned"];
  const open = (await scout(config)).filter((file) => !settled.includes(statusOf(file)));
  const fresh = open.filter((file) => statusOf(file) !== "deferred");
  const deferred = open.filter((file) => statusOf(file) === "deferred");
  return [...unfinished, ...fresh, ...deferred].slice(0, config.maxFiles);
}

// The errors that stopped the night were probably not those files' fault, so they are not counted.
function forgiveErrors(config, progress, files) {
  for (const file of files) {
    const entry = progress.files[file];
    entry.errors -= 1;
    entry.status = "deferred";
  }
  writeJson(progressPath(config), progress);
}

// Returns why the batch had to stop early, or undefined. No file is started after the deadline.
async function handleFiles(context, progress, files) {
  const failing = [];
  for (const file of files) {
    if (Date.now() >= context.deadline) break;
    const verdict = await handleFile(context, progress, file);
    if (verdict === "blocked") return progress.files[file].reason;
    if (verdict === "error") failing.push(file);
    else failing.length = 0;
    if (failing.length === MAX_ERRORS_IN_A_ROW) {
      forgiveErrors(context.config, progress, failing);
      const reason = `${MAX_ERRORS_IN_A_ROW} files in a row failed with errors`;
      context.log("run.blocked", { reason });
      return reason;
    }
  }
  return undefined;
}

export async function runNight(config, options = {}) {
  const { publish = publishAndGate, merge, log = createRunLog(config), deadline = Infinity } = options;
  const unlock = lock(config);
  try {
    log("night.started", { dryRun: config.dryRun });
    if (killOrphan(join(config.stateDir, "child.json"))) log("orphan.killed");
    const progress = readJson(progressPath(config)) ?? { files: {} };
    const files = await chooseFiles(config, progress);
    log("scout.finished", { files });

    const reason = await handleFiles({ config, log, publish, merge, deadline }, progress, files);
    const blocked = reason !== undefined;
    const report = writeReport(config, log, files, progress);
    log("night.finished", { blocked, report });
    return { blocked, reason, files, progress, log: log.file, report };
  } finally {
    unlock();
  }
}
