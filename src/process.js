import { spawn } from "node:child_process";
import { accessSync, constants, readFileSync, rmSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { readJson, writeJson } from "./files.js";

const OUTPUT_LIMIT = 20_000;

export function findExecutable(name) {
  const candidates = name.includes("/")
    ? [resolve(name)]
    : (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).map((dir) => join(dir, name));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here; try the next directory.
    }
  }
  throw new Error(`${name} was not found on PATH`);
}

export function missingTools(names) {
  return [...new Set(names.filter(Boolean))].filter((name) => {
    try {
      findExecutable(name);
      return false;
    } catch {
      return true;
    }
  });
}

export function withoutSecrets(env = process.env) {
  const clean = { ...env };
  for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "SONAR_TOKEN", "DISCORD_WEBHOOK_URL"]) delete clean[name];
  return clean;
}

function killGroup(pid) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

// A killed run can leave its Tirion or test process editing the worktree. Stop it before resuming.
export function killOrphan(childFile) {
  const child = readJson(childFile);
  if (child === undefined) return false;
  let command = "";
  try {
    command = readFileSync(`/proc/${child.pid}/cmdline`, "utf8");
  } catch {
    // No such process (or no /proc on this platform).
  }
  const alive = command.includes(child.name);
  if (alive) killGroup(child.pid);
  rmSync(childFile, { force: true });
  return alive;
}

export function run(command, args, { cwd, env = process.env, timeoutMs = 120_000, childFile, stdoutLimit = OUTPUT_LIMIT } = {}) {
  const executable = findExecutable(command);
  return new Promise((done, reject) => {
    const child = spawn(executable, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    if (childFile) writeJson(childFile, { pid: child.pid, name: command.split("/").at(-1) });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (chunk) => (stdout = (stdout + chunk).slice(-stdoutLimit)));
    child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-OUTPUT_LIMIT)));
    const stop = () => killGroup(child.pid);
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    process.once("exit", stop);
    const finish = () => {
      clearTimeout(timer);
      process.removeListener("exit", stop);
      if (childFile) rmSync(childFile, { force: true });
    };
    child.on("error", (error) => {
      finish();
      reject(error);
    });
    child.on("close", (code) => {
      finish();
      done({ code, stdout, stderr, timedOut });
    });
  });
}
