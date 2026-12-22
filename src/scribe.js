// Commits the run logs and reports to this repository and pushes them. Only runs/ is committed.
import { realpathSync } from "node:fs";
import { relative } from "node:path";
import { git } from "./ghost.js";

async function push(dir) {
  const first = await git(dir, ["push", "origin", "HEAD"], { allowFailure: true });
  if (first.code === 0) return;
  // Someone else pushed first. Replay our commits on top of theirs and try once more.
  const branch = (await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
  const pull = await git(dir, ["pull", "--rebase", "--autostash", "origin", branch], { allowFailure: true });
  if (pull.code !== 0) {
    await git(dir, ["rebase", "--abort"], { allowFailure: true });
    throw new Error(`git pull failed: ${pull.stderr.trim()}`);
  }
  await git(dir, ["push", "origin", "HEAD"]);
}

export async function publishLogs(config, message) {
  if (!config.pushLogs || config.dryRun) return { pushed: false, reason: "Log publishing is off" };
  const dir = config.projectDir;
  const top = await git(dir, ["rev-parse", "--show-toplevel"], { allowFailure: true });
  if (top.code !== 0 || realpathSync(top.stdout.trim()) !== realpathSync(dir)) {
    return { pushed: false, reason: "The project folder is not a git repository" };
  }
  const runs = relative(dir, config.runsDir);
  await git(dir, ["add", "--", runs]);
  const staged = await git(dir, ["diff", "--cached", "--quiet", "--", runs], { allowFailure: true });
  if (staged.code !== 0) await git(dir, ["commit", "--quiet", "-m", message, "--", runs]);
  await push(dir);
  return { pushed: true };
}
