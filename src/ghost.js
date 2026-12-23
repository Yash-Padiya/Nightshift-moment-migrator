// Everything that reads or changes the Ghost clone. Changes happen only in a worktree that the
// agents own, under STATE_DIR, so the user's own checkout is never touched.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { slugFor } from "./files.js";
import { run, withoutSecrets } from "./process.js";
import { withRetry } from "./retry.js";
import { parseResult, recordUsage } from "./usage.js";

const MOMENT_IMPORT = String.raw`(require\(|from )['"]moment(-timezone)?['"]`;
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const TEST_FILE = /\.test\.[jt]sx?$/;
// Acceptance tests need a browser setup of their own, so they are neither migrated nor run.
const BROWSER_TEST = /\.acceptance\.test\./;
const REVIEW_DIFF_LIMIT = 60_000;
// Ghost lists the imports its boundary rules still allow here. A migrated service drops its moment entry.
export const KNOWN_VIOLATIONS = ".dependency-cruiser-known-violations.json";
// Ghost does not let these files import luxon: their dates go through #support/time or plain Date.
const SERVICES = "ghost/core/server/services/";
// Tirion's JSON result grows with every model step and must be read whole.
const TIRION_OUTPUT_LIMIT = 10_000_000;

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

// The fork's branch as GitHub has it, so earlier merges are seen. The local branch is the fallback.
export async function baseRef(config) {
  const remote = `refs/remotes/origin/${config.baseBranch}`;
  const found = await git(config.repoPath, ["rev-parse", "--verify", "--quiet", remote], { allowFailure: true });
  return found.code === 0 ? `origin/${config.baseBranch}` : config.baseBranch;
}

// Updates only the remote-tracking branch; the user's checkout is not touched.
export async function syncBase(config) {
  const remote = await git(config.repoPath, ["remote", "get-url", "origin"], { allowFailure: true });
  if (remote.code === 0) await git(config.repoPath, ["fetch", "--quiet", "origin", config.baseBranch]);
}

// Files still importing moment, in the order the scope folders are listed.
export async function scout(config) {
  const ref = await baseRef(config);
  const matches = await grepFiles(config.repoPath, ["-E", "-e", MOMENT_IMPORT, ref, "--", ...config.scope]);
  const folder = (file) => config.scope.findIndex((scope) => file.startsWith(`${scope}/`));
  return matches
    .map((match) => match.slice(ref.length + 1))
    .filter((file) => SOURCE_FILE.test(file) && !BROWSER_TEST.test(file))
    .sort((a, b) => folder(a) - folder(b) || a.localeCompare(b));
}

async function assertOwnWorktree(path) {
  const top = (await git(path, ["rev-parse", "--show-toplevel"])).stdout.trim();
  if (realpathSync(top) !== realpathSync(path)) throw new Error(`${path} is not the agents' own worktree`);
}

export async function prepareWorktree(config, file) {
  const path = worktreePath(config);
  if (!existsSync(join(path, ".git"))) {
    await git(config.repoPath, ["worktree", "prune"]);
    await git(config.repoPath, ["worktree", "add", "--detach", path, await baseRef(config)]);
  }
  await assertOwnWorktree(path);
  await discardChanges(path);
  const branch = branchFor(file);
  const exists = await git(path, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { allowFailure: true });
  const target = exists.code === 0 ? [branch] : ["--no-track", "-c", branch, await baseRef(config)];
  await git(path, ["switch", ...target]);
  return path;
}

async function discardChanges(path) {
  await git(path, ["reset", "--hard", "--quiet"]);
  await git(path, ["clean", "-fdq"]);
}

export async function hasAttemptCommit(config, path, attempt) {
  const args = ["log", "--format=%H", `--grep=^Nightshift-Attempt: ${attempt}$`, `${await baseRef(config)}..HEAD`];
  return (await git(path, args)).stdout.trim() !== "";
}

function targetFor(file) {
  if (!file.startsWith(SERVICES)) return ["Migrate the date handling in one file from moment/moment-timezone to Luxon."];
  return [
    "Migrate the date handling in one file away from moment/moment-timezone.",
    "This file is a Ghost service, and Ghost's boundary lint forbids services to import luxon. Use plain",
    "Date and Intl, and the helpers in '#support/time' (framework/support/src/time/clock.ts), as other",
    "services do. Do not import luxon, moment or temporal-polyfill.",
  ];
}

function fixPrompt(file, lessons) {
  const history = lessons.length ? `\nEarlier attempts failed. Fix these problems:\n${lessons.join("\n")}\n` : "";
  return [
    ...targetFor(file),
    `File: ${file}`,
    "Edit only that file. Keep its behaviour identical, including time zones, DST, format tokens and",
    "what callers receive. Remove every moment import from it. Do not commit or push.",
    "Ghost sets the default time zone of moment and luxon to UTC (ghost/core/server/overrides.js), so",
    "moment() and moment().format() mean UTC here. Never use the system or local time zone instead.",
    `If ${KNOWN_VIOLATIONS} lists a moment or moment-timezone import from this file, remove that`,
    "entry too, and change nothing else in it.",
    "Keep its types correct. In a test file, keep every test and assertion as strict as before.",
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
function runTirion(config, path, args, { job, onRetry }) {
  const once = async () => {
    await discardChanges(path);
    const started = Date.now();
    const output = await run(config.tirionBin, ["--format", "result-json", ...args], {
      cwd: path,
      env: withoutSecrets(),
      timeoutMs: config.tirionTimeoutMs + 30_000,
      childFile: childFile(config),
      stdoutLimit: TIRION_OUTPUT_LIMIT,
    });
    // Recorded on every try: a run that failed used tokens too.
    const { answer, report } = parseResult(output.stdout);
    recordUsage(config, { ...job, ms: Date.now() - started, exitCode: output.code }, report);
    // The JSON result carries the failure too, so the reason survives if stderr lacks it.
    const failure = typeof report?.error === "string" ? report.error : report?.error?.message;
    const stderr = failure ? `${output.stderr}\nerror: ${failure}` : output.stderr;
    const result = { ...output, stdout: answer, stderr };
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
  const result = await runTirion(config, path, args, { job: { role: "fixer", file, attempt }, onRetry });
  if (result.timedOut || result.code === 143) return { changed: false, reason: "Tirion timed out" };
  if (result.code !== 0) {
    // The `error:` line says why; the rest of stderr is Tirion's progress output.
    const cause = result.stderr.split("\n").findLast((line) => line.startsWith("error:"));
    throw new Error(`Tirion exited ${result.code}: ${cause ?? result.stderr.slice(-2000)}`);
  }

  const changed = await changedFiles(path);
  if (changed.length === 0) return { changed: false, reason: "Tirion made no change" };
  const allowed = [file, KNOWN_VIOLATIONS];
  const others = changed.filter((name) => !allowed.includes(name));
  if (others.length > 0) {
    await discardChanges(path);
    return { changed: false, reason: `Tirion also changed other files: ${others.join(", ")}` };
  }
  await git(path, ["add", "--", ...changed]);
  await git(path, ["commit", "--quiet", "-m", `Migrated ${file} to Luxon`, "-m", `Nightshift-Attempt: ${attempt}`]);
  return { changed: true };
}

export function packageFor(config, file) {
  const found = config.packageDirs.find((dir) => file.startsWith(`${dir}/`));
  if (!found) throw new Error(`No package in GHOST_PACKAGE_DIRS holds ${file}`);
  return found;
}

export async function findTests(config, path, file) {
  if (TEST_FILE.test(file)) return [file];
  const packageDir = packageFor(config, file);
  const module = file.replace(SOURCE_FILE, "");
  // Ghost keeps unit tests under test/unit; the admin client keeps them beside the source.
  const unit = `${packageDir}/test/unit`;
  const testDirs = existsSync(join(path, unit)) ? [unit] : [`${packageDir}/src`];
  const relative = module.replace(`${packageDir}/core/`, "");
  const mirrored = [`${unit}/${relative}`, module]
    .flatMap((stem) => ["js", "ts", "tsx"].map((extension) => `${stem}.test.${extension}`))
    .filter((candidate) => existsSync(join(path, candidate)));

  const suffix = module.split("/").slice(-2).join("/");
  const patterns = ["'", '"', ".js'", ".ts'"].flatMap((end) => ["-e", `${suffix}${end}`]);
  const importing = await grepFiles(path, ["-F", ...patterns, "--", ...testDirs]);
  const tests = [...mirrored, ...importing].filter((name) => TEST_FILE.test(name) && !BROWSER_TEST.test(name));
  return [...new Set(tests)];
}

async function runInGhost(config, command, cwd) {
  const [name, ...args] = command;
  return run(name, args, { cwd, env: withoutSecrets(), timeoutMs: config.testTimeoutMs, childFile: childFile(config) });
}

// Runs `check` on the files as they were before the change. A check that fails there too says nothing
// about the migration, so no attempt is used.
async function passedBefore(config, path, file, check) {
  const files = [file, KNOWN_VIOLATIONS].filter((name) => existsSync(join(path, name)));
  await git(path, ["checkout", "--quiet", await baseRef(config), "--", ...files]);
  const baseline = await check();
  await git(path, ["checkout", "--quiet", "HEAD", "--", ...files]);
  return baseline.code === 0;
}

const readPackage = (dir) => (existsSync(join(dir, "package.json")) ? JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) : {});

// Some tests read generated assets, which Ghost's own `test` script builds first. A `pnpm <script>`
// build is skipped for a package without that script.
async function buildAssets(config, dir) {
  const [name, script] = config.buildCommand;
  if (!name || (name === "pnpm" && !readPackage(dir).scripts?.[script])) return;
  const build = await runInGhost(config, config.buildCommand, dir);
  if (build.code !== 0) throw new Error(`Asset build failed: ${build.stderr.slice(-2000)}`);
}

// Ghost's CI rejects unformatted code, and Tirion has no shell to run the formatter. A separate
// commit, not an amend, so a branch that was already pushed still takes a plain push.
async function formatChange(config, path, file) {
  if (config.formatCommand.length === 0) return;
  const files = [file, KNOWN_VIOLATIONS].filter((name) => existsSync(join(path, name)));
  const changed = (await git(path, ["diff", "--name-only", `${await baseRef(config)}...HEAD`, "--", ...files])).stdout.split("\n").filter(Boolean);
  if (changed.length === 0) return;
  const formatted = await runInGhost(config, [...config.formatCommand, ...changed], path);
  // A formatter that cannot run leaves the change as it is; Ghost's CI will say so on the PR.
  if (formatted.code !== 0) return;
  const status = await git(path, ["status", "--porcelain", "--", ...changed]);
  if (status.stdout.trim() === "") return;
  await git(path, ["add", "--", ...changed]);
  await git(path, ["commit", "--quiet", "-m", `Formatted ${file}`]);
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
    if (install.code !== 0) {
      // A half-installed node_modules would be taken for a finished one on the next try.
      await git(path, ["clean", "-fdqX"]);
      throw new Error(`Dependency install failed: ${install.stderr.slice(-2000)}`);
    }
  }
  await formatChange(config, path, file);
  const packageName = packageFor(config, file);
  const packageDir = join(path, packageName);
  await buildAssets(config, packageDir);
  const sha = (await git(path, ["rev-parse", "HEAD"])).stdout.trim();
  const relativeTests = tests.map((name) => name.slice(packageName.length + 1));
  const checks = [{ label: "Unit tests", check: () => runInGhost(config, [...config.testCommand, ...relativeTests], packageDir) }];
  if (config.typecheckCommand.length > 0) {
    const command = config.typecheckCommand.map((word) => word.replace("{package}", readPackage(packageDir).name));
    checks.push({ label: "Type checks", check: () => runInGhost(config, command, path) });
  }
  // Ghost's own CI fails on these. A lint that fails on the unchanged file too is ignored rather
  // than stopping the night: it cannot tell this change apart.
  const lints = [
    ["Boundary lint", config.boundariesCommand],
    ["Oxlint", config.oxlintCommand],
  ];
  for (const [label, lint] of lints.filter(([, words]) => words.length > 0)) {
    checks.push({ label, optional: true, check: () => runInGhost(config, [...lint, file], path) });
  }
  for (const { label, check, optional } of checks) {
    const result = await check();
    if (result.code !== 0) {
      if (!(await passedBefore(config, path, file, check))) {
        if (optional) continue;
        throw new Error(`${label} already fail without the change to ${file}`);
      }
      const output = `${result.stdout}\n${result.stderr}`.slice(-3000);
      return { verdict: "fail", reason: `${label} failed:\n${output}` };
    }
  }
  return { verdict: "pass", tests, sha };
}

function reviewPrompt(file, diff) {
  return [
    "Review one change that migrates a file from moment/moment-timezone to Luxon. It will be merged",
    "without a person reading it. Do not edit anything and read only files inside this repository.",
    "Look for changed behaviour: time zones, DST, format tokens, locale, mutability, invalid dates,",
    "rounding in differences, the type callers receive, and tests or assertions made weaker.",
    "Reject only for a concrete problem. End your reply with one line, exactly",
    "`VERDICT: APPROVE` or `VERDICT: REJECT: <the problem>`.",
    `File: ${file}`,
    diff,
  ].join("\n");
}

// The Reviewer's second opinion: a fresh Tirion, in read-only mode, that did not write the change.
export async function reviewChange(config, { file, attempt, onRetry }) {
  const path = await prepareWorktree(config, file);
  await git(path, ["clean", "-fdqX"]);
  const diff = (await git(path, ["diff", `${await baseRef(config)}...HEAD`, "--", file])).stdout;
  if (diff.length > REVIEW_DIFF_LIMIT) return { verdict: "skip", reason: "The change is too large to review" };
  const args = [
    "--cd", path,
    "--access", "workspace",
    "--mode", "ask",
    "--prompt-permission-mode", "fail-on-ask",
    "--deny-tool", "shell",
    "--no-subagents",
    "--no-memory-auto-save",
    "--timeout", String(config.tirionTimeoutMs / 1000),
    "--prompt", reviewPrompt(file, diff),
  ];
  const result = await runTirion(config, path, args, { job: { role: "review", file, attempt }, onRetry });
  if (result.code !== 0) throw new Error(`Tirion review exited ${result.code}: ${result.stderr.slice(-1000)}`);
  const verdict = result.stdout.split("\n").findLast((line) => line.includes("VERDICT:"));
  if (verdict?.includes("VERDICT: APPROVE")) return { verdict: "pass" };
  if (verdict?.includes("VERDICT: REJECT")) return { verdict: "fail", reason: `Code review: ${result.stdout.slice(-3000)}` };
  throw new Error("The code review gave no verdict");
}
