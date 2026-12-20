// Everything that reads or changes the Ghost clone. Changes happen only in a worktree that the
// agents own, under STATE_DIR, so the user's own checkout is never touched.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { slugFor } from "./files.js";
import { run, withoutSecrets } from "./process.js";
import { withRetry } from "./retry.js";

const MOMENT_IMPORT = String.raw`(require\(|from )['"]moment(-timezone)?['"]`;
const SOURCE_FILE = /\.[cm]?[jt]s$/;
const TEST_FILE = /\.test\.[jt]s$/;

export const branchFor = (file) => `nightshift/luxon/${slugFor(file)}`;
export const worktreePath = (config) => join(config.stateDir, "ghost-worktree");
const childFile = (config) => join(config.stateDir, "child.json");

export async function git(cwd, args, { allowFailure = false } = {}) {
  const result = await run("git", args, { cwd });
  const detail = result.timedOut ? "timed out" : result.stderr.trim();
  if (result.code !== 0 && !allowFailure) throw new Error(`git ${args[0]} failed: ${detail}`);
  return result;
}

// git grep exits 1 when nothing matches, and higher on a real error.
async function grepFiles(cwd, args) {
  const result = await git(cwd, ["grep", "-l", ...args], { allowFailure: true });
  if (result.code > 1) throw new Error(`git grep failed: ${result.stderr.trim()}`);
  return result.stdout.split("\n").filter(Boolean);
}

export async function scout(config) {
  const prefix = `${config.baseBranch}:`;
  const matches = await grepFiles(config.repoPath, ["-E", "-e", MOMENT_IMPORT, config.baseBranch, "--", config.scope]);
  return matches
    .map((match) => match.slice(prefix.length))
    .filter((file) => SOURCE_FILE.test(file))
    .sort((a, b) => a.localeCompare(b));
}

async function assertOwnWorktree(path) {
  const top = (await git(path, ["rev-parse", "--show-toplevel"])).stdout.trim();
  if (realpathSync(top) !== realpathSync(path)) throw new Error(`${path} is not the agents' own worktree`);
}

export async function prepareWorktree(config, file) {
  const path = worktreePath(config);
  if (!existsSync(join(path, ".git"))) {
    await git(config.repoPath, ["worktree", "prune"]);
    await git(config.repoPath, ["worktree", "add", "--detach", path, config.baseBranch]);
  }
  await assertOwnWorktree(path);
  await discardChanges(path);
  const branch = branchFor(file);
  const exists = await git(path, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { allowFailure: true });
  const target = exists.code === 0 ? [branch] : ["-c", branch, config.baseBranch];
  await git(path, ["switch", ...target]);
  return path;
}

async function discardChanges(path) {
  await git(path, ["reset", "--hard", "--quiet"]);
  await git(path, ["clean", "-fdq"]);
}

export async function hasAttemptCommit(config, path, attempt) {
  const args = ["log", "--format=%H", `--grep=^Nightshift-Attempt: ${attempt}$`, `${config.baseBranch}..HEAD`];
  return (await git(path, args)).stdout.trim() !== "";
}

function fixPrompt(file, lessons) {
  const history = lessons.length ? `\nEarlier attempts failed. Fix these problems:\n${lessons.join("\n")}\n` : "";
  return [
    "Migrate the date handling in one file from moment/moment-timezone to Luxon.",
    `File: ${file}`,
    "Edit only that file. Keep its behaviour identical, including time zones, DST, format tokens and",
    "what callers receive. Remove every moment import from it. Do not commit or push.",
    "Read only files inside this repository, never node_modules or anything outside it. You have no shell.",
    history,
  ].join("\n");
}

async function changedFiles(path) {
  const { stdout } = await git(path, ["status", "--porcelain", "-z", "--untracked-files=all"]);
  return stdout.split("\0").filter(Boolean).map((entry) => entry.slice(3));
}

const EXIT_CONNECTION_LOST = 75;
const GAVE_UP_RECONNECTING = /gave up after \d+ reconnect attempts/;
const PROVIDER_LOST = "Tirion lost the model provider";

// Tirion documents exit 75 for an unreachable provider, but some providers end with exit 1 after
// their reconnects run out. Both are safe to run again, each time from a clean worktree.
function runTirion(config, path, args, onRetry) {
  const once = async () => {
    await discardChanges(path);
    const result = await run(config.tirionBin, args, {
      cwd: path,
      env: withoutSecrets(),
      timeoutMs: config.tirionTimeoutMs + 30_000,
      childFile: childFile(config),
    });
    const gaveUp = result.code === 1 && GAVE_UP_RECONNECTING.test(result.stderr);
    if (result.code === EXIT_CONNECTION_LOST || gaveUp) throw new Error(`${PROVIDER_LOST} (exit ${result.code})`);
    return result;
  };
  return withRetry(config, once, { onRetry, retryable: (error) => error.message.startsWith(PROVIDER_LOST) });
}

export async function fixFile(config, { file, attempt, onRetry }, lessons) {
  const path = await prepareWorktree(config, file);
  if (await hasAttemptCommit(config, path, attempt)) return { changed: true, note: "commit from before the restart" };
  // Installed dependencies link to a store outside the worktree, and Tirion reading one there ends the
  // run under fail-on-ask. The test step installs them again.
  await git(path, ["clean", "-fdqX"]);

  const args = [
    "--cd", path,
    "--access", "workspace",
    "--mode", "build",
    "--prompt-permission-mode", "fail-on-ask",
    "--deny-tool", "shell",
    "--no-subagents",
    "--no-memory-auto-save",
    "--timeout", String(config.tirionTimeoutMs / 1000),
    "--prompt", fixPrompt(file, lessons),
  ];
  const result = await runTirion(config, path, args, onRetry);
  if (result.timedOut || result.code === 143) return { changed: false, reason: "Tirion timed out" };
  if (result.code !== 0) {
    // The `error:` line says why; the rest of stderr is Tirion's progress output.
    const cause = result.stderr.split("\n").findLast((line) => line.startsWith("error:"));
    throw new Error(`Tirion exited ${result.code}: ${cause ?? result.stderr.slice(-2000)}`);
  }

  const changed = await changedFiles(path);
  if (changed.length === 0) return { changed: false, reason: "Tirion made no change" };
  const others = changed.filter((name) => name !== file);
  if (others.length > 0) {
    await discardChanges(path);
    return { changed: false, reason: `Tirion also changed other files: ${others.join(", ")}` };
  }
  await git(path, ["add", "--", file]);
  await git(path, ["commit", "--quiet", "-m", `Migrated ${file} to Luxon`, "-m", `Nightshift-Attempt: ${attempt}`]);
  return { changed: true };
}

export async function findTests(config, path, file) {
  const corePrefix = `${config.packageDir}/core/`;
  const module = file.replace(SOURCE_FILE, "");
  const relative = module.startsWith(corePrefix) ? module.slice(corePrefix.length) : module;
  const testDir = `${config.packageDir}/test/unit`;
  const mirrored = [".test.js", ".test.ts"]
    .map((extension) => `${testDir}/${relative}${extension}`)
    .filter((candidate) => existsSync(join(path, candidate)));

  const suffix = module.split("/").slice(-2).join("/");
  const patterns = ["'", '"', ".js'", ".ts'"].flatMap((end) => ["-e", `${suffix}${end}`]);
  const importing = await grepFiles(path, ["-F", ...patterns, "--", testDir]);
  return [...new Set([...mirrored, ...importing.filter((name) => TEST_FILE.test(name))])];
}

async function runInGhost(config, command, cwd) {
  const [name, ...args] = command;
  return run(name, args, { cwd, env: withoutSecrets(), timeoutMs: config.testTimeoutMs, childFile: childFile(config) });
}

// Tests that fail on the unchanged file too say nothing about the migration, so no attempt is used.
async function assertPassedBefore(config, path, file, runTests) {
  await git(path, ["checkout", "--quiet", config.baseBranch, "--", file]);
  const baseline = await runTests();
  await git(path, ["checkout", "--quiet", "HEAD", "--", file]);
  if (baseline.code !== 0) throw new Error(`Unit tests already fail without the change to ${file}`);
}

// Local checks for one attempt. `fail` goes back to the Fixer; `skip` needs a person.
export async function testFile(config, { file, attempt }) {
  const path = await prepareWorktree(config, file);
  if (!(await hasAttemptCommit(config, path, attempt))) return { verdict: "fail", reason: "No change was committed" };
  if (new RegExp(MOMENT_IMPORT).test(readFileSync(join(path, file), "utf8"))) {
    return { verdict: "fail", reason: `${file} still imports moment` };
  }
  const tests = await findTests(config, path, file);
  if (tests.length === 0) return { verdict: "skip", reason: "No unit test covers this file" };

  if (config.installCommand.length > 0 && !existsSync(join(path, "node_modules"))) {
    const install = await runInGhost(config, config.installCommand, path);
    if (install.code !== 0) throw new Error(`Dependency install failed: ${install.stderr.slice(-2000)}`);
  }
  const packageDir = join(path, config.packageDir);
  // Some tests read generated assets, which Ghost's own `test` script builds first.
  if (config.buildCommand.length > 0) {
    const build = await runInGhost(config, config.buildCommand, packageDir);
    if (build.code !== 0) throw new Error(`Asset build failed: ${build.stderr.slice(-2000)}`);
  }
  const sha = (await git(path, ["rev-parse", "HEAD"])).stdout.trim();
  const relativeTests = tests.map((name) => name.slice(config.packageDir.length + 1));
  const runTests = () => runInGhost(config, [...config.testCommand, ...relativeTests], packageDir);
  const result = await runTests();
  if (result.code !== 0) {
    await assertPassedBefore(config, path, file, runTests);
    const output = `${result.stdout}\n${result.stderr}`.slice(-3000);
    return { verdict: "fail", reason: `Unit tests failed:\n${output}` };
  }
  return { verdict: "pass", tests, sha };
}
