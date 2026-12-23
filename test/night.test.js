import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";
import { prepareWorktree } from "../src/ghost.js";
import { runNight } from "../src/night.js";
import { findExecutable } from "../src/process.js";
import { createFixture, TARGET } from "./fixture.js";

const pass = async () => ({ verdict: "pass", pr: "https://example.com/pr/1" });
const tirionCalls = (root) => readFileSync(join(root, "bin/calls.log"), "utf8").trim().split("\n");
const logSteps = (file) => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));

test("migrates a file, logs every step with a time, and does not repeat finished work", async () => {
  const { root, config, repo } = createFixture();
  const result = await runNight(config, { publish: pass });

  assert.equal(result.progress.files[TARGET].status, "done");
  const entries = logSteps(result.log);
  assert.ok(entries.every((entry) => !Number.isNaN(Date.parse(entry.time))));
  const steps = entries.map((entry) => entry.step);
  for (const step of ["fix.started", "fix.finished", "review.started", "review.finished", "night.finished"]) {
    assert.ok(steps.includes(step), step);
  }
  assert.match(readFileSync(join(repo, TARGET), "utf8"), /moment/, "the user's checkout is untouched");

  await runNight(config, { publish: pass });
  assert.equal(tirionCalls(root).length, 1);
});

test("a failed gate is retried, then the file is left for a person", async () => {
  const { config } = createFixture();
  let checks = 0;
  const publish = async () => {
    checks += 1;
    return { verdict: "fail", reason: "Quality gate failed: new_maintainability_rating" };
  };
  const result = await runNight(config, { publish });

  assert.equal(checks, 1, "the fake Fixer changes nothing on attempt 2, so it never reaches the gate");
  assert.equal(result.progress.files[TARGET].status, "needs-human");
  assert.equal(result.progress.files[TARGET].attempts, 2);
});

test("a change outside the target file is rejected", async () => {
  const { root, config } = createFixture({ MAX_ATTEMPTS: "1" });
  writeFileSync(join(root, "bin/touch-other"), "");
  const result = await runNight(config, { publish: pass });

  assert.equal(result.progress.files[TARGET].status, "needs-human");
  assert.match(result.progress.files[TARGET].reason, /other files: extra\.txt/);
});

test("a broken environment stops the night without using an attempt", async () => {
  const { config } = createFixture();
  const result = await runNight(config, {
    publish: async () => {
      throw new Error("gh is not signed in");
    },
  });

  assert.equal(result.blocked, false, "an unknown error belongs to the file");
  assert.equal(result.progress.files[TARGET].status, "deferred");
  assert.equal(result.progress.files[TARGET].attempts, 0);
});

test("a refused sign-in stops the night without counting anything against the file", async () => {
  const { config } = createFixture({}, ["zeta"]);
  const result = await runNight(config, {
    publish: async () => {
      throw new Error("gh pr list failed: HTTP 401: Bad credentials");
    },
  });

  assert.equal(result.blocked, true);
  assert.deepEqual(Object.keys(result.progress.files), [TARGET]);
  assert.equal(result.progress.files[TARGET].errors, undefined);
});

test("a bad file is set aside, the next one is done, and it is given up after MAX_ATTEMPTS", async () => {
  const { config } = createFixture({}, ["zeta"]);
  const publish = async (_config, { file }) => {
    if (file === TARGET) throw new Error("git push failed: ! [rejected] non-fast-forward");
    return { verdict: "pass" };
  };
  const first = await runNight(config, { publish });
  assert.equal(first.blocked, false);
  assert.equal(first.progress.files[TARGET].status, "deferred");
  assert.equal(first.progress.files["ghost/core/server/zeta.js"].status, "done");

  const second = await runNight(config, { publish });
  assert.equal(second.progress.files[TARGET].status, "needs-human");
  assert.equal(second.progress.files[TARGET].attempts, 0);
});

test("a deferred file waits behind files not tried yet", async () => {
  const { config } = createFixture({ MAX_FILES_PER_RUN: "1" }, ["zeta"]);
  const publish = async () => {
    throw new Error("git push failed: rejected");
  };
  await runNight(config, { publish });
  const second = await runNight(config, { publish });

  assert.deepEqual(second.files, ["ghost/core/server/zeta.js"]);
});

test("three errors in a row stop the night and are not counted", async () => {
  const { config } = createFixture({}, ["eta", "theta", "zeta"]);
  const result = await runNight(config, {
    publish: async () => {
      throw new Error("something new");
    },
  });

  assert.equal(result.blocked, true);
  const entries = Object.values(result.progress.files);
  assert.equal(entries.length, 3);
  assert.ok(entries.every((entry) => entry.status === "deferred" && entry.errors === 0));
});

test("Tirion exit 75 is retried from a clean worktree without using an attempt", async () => {
  const { root, config } = createFixture();
  config.retryDelayMs = 1;
  writeFileSync(join(root, "bin/lose-connection"), "2");
  const result = await runNight(config, { publish: pass });

  assert.equal(result.progress.files[TARGET].status, "done");
  assert.equal(result.progress.files[TARGET].attempts, 1);
  assert.equal(tirionCalls(root).length, 3);
  assert.equal(logSteps(result.log).filter((entry) => entry.step === "retry").length, 2);
});

test("Tirion giving up on reconnects with exit 1 is retried too", async () => {
  const { root, config } = createFixture();
  config.retryDelayMs = 1;
  writeFileSync(join(root, "bin/lose-connection"), "1");
  writeFileSync(join(root, "bin/as-exit-1"), "");
  const result = await runNight(config, { publish: pass });

  assert.equal(result.progress.files[TARGET].status, "done");
  assert.equal(tirionCalls(root).length, 2);
});

test("dependencies left by an earlier test run are removed before Tirion starts", async () => {
  const { config } = createFixture();
  const path = await prepareWorktree(config, TARGET);
  writeFileSync(join(config.repoPath, ".git/info/exclude"), "node_modules\n");
  mkdirSync(join(path, "node_modules/dep"), { recursive: true });
  const result = await runNight(config, { publish: pass });

  assert.equal(result.progress.files[TARGET].status, "done");
});

test("tests that already fail without the change use no attempt", async () => {
  const { config, repo } = createFixture();
  writeFileSync(join(repo, "ghost/test/unit/server/dates.test.js"), "throw new Error('missing asset');\n");
  execFileSync(findExecutable("git"), ["commit", "--quiet", "-am", "Broke the test"], { cwd: repo });
  // Inherited from this test run, it makes the fake Ghost's `node --test` exit 0 on failures.
  delete process.env.NODE_TEST_CONTEXT;
  const result = await runNight(config, { publish: pass });

  assert.equal(result.progress.files[TARGET].status, "deferred");
  assert.equal(result.progress.files[TARGET].attempts, 0);
  assert.match(result.progress.files[TARGET].reason, /already fail without the change/);
});

test("a provider that stays unreachable stops the night", async () => {
  const { root, config } = createFixture({ RETRY_LIMIT: "2" });
  config.retryDelayMs = 1;
  writeFileSync(join(root, "bin/lose-connection"), "99");
  const result = await runNight(config, { publish: pass });

  assert.equal(result.blocked, true);
  assert.equal(tirionCalls(root).length, 3);
  assert.equal(result.progress.files[TARGET].attempts, 0);
  assert.equal(result.progress.files[TARGET].errors, undefined);
});

test("a dry run changes nothing", async () => {
  const { root, config } = createFixture({ DRY_RUN: "true" });
  const result = await runNight(config);

  assert.equal(result.progress.files[TARGET].status, "planned");
  assert.equal(existsSync(join(root, "bin/calls.log")), false);
  assert.equal(existsSync(join(config.stateDir, "ghost-worktree")), false);
});

test("after SIGKILL during the check, a new process resumes without running the Fixer again", async () => {
  const { root, env, config } = createFixture();
  const marker = join(root, "checking");
  const script = fileURLToPath(new URL("./hanging-run.js", import.meta.url));
  const child = spawn(process.execPath, [script, root, marker], { env: { ...process.env, ...env }, stdio: "ignore" });
  const exited = new Promise((done) => child.once("exit", (code, signal) => done(signal)));
  for (let tries = 0; !existsSync(marker); tries += 1) {
    assert.ok(tries < 600 && child.exitCode === null, "the child never reached the check");
    await sleep(50);
  }
  child.kill("SIGKILL");
  assert.equal(await exited, "SIGKILL");

  const result = await runNight(config, { publish: pass });

  assert.equal(result.progress.files[TARGET].status, "done");
  assert.equal(result.progress.files[TARGET].attempts, 1);
  assert.equal(tirionCalls(root).length, 1);
  assert.ok(logSteps(result.log).some((entry) => entry.step === "run.resumed"));
});

// A fake boundary lint: `rule` gets the file's text and returns true when the lint passes.
function withLint(rule) {
  const fixture = createFixture({ MAX_ATTEMPTS: "1" });
  const lint = join(fixture.root, "bin/lint.js");
  writeFileSync(lint, `const text = require("node:fs").readFileSync(process.argv[2], "utf8");\nprocess.exit((${rule})(text) ? 0 : 1);\n`);
  const env = { ...fixture.env, GHOST_BOUNDARIES_COMMAND: `${process.execPath} ${lint}` };
  return { ...fixture, config: loadConfig(env, fixture.root) };
}

test("a change that breaks Ghost's boundary lint is sent back to the Fixer", async () => {
  const { config } = withLint("(text) => text.includes('moment')");
  const result = await runNight(config, { publish: pass });

  assert.equal(result.progress.files[TARGET].status, "needs-human");
  assert.match(result.progress.files[TARGET].reason, /^Boundary lint failed/);
});

test("a boundary lint that fails without the change too is ignored", async () => {
  const { config } = withLint("() => false");
  const result = await runNight(config, { publish: pass });

  assert.equal(result.progress.files[TARGET].status, "done");
});

test("the formatter's changes go in a commit of their own, and the file is still checked", async () => {
  const fixture = createFixture();
  const format = join(fixture.root, "bin/format.js");
  writeFileSync(format, 'const fs = require("node:fs");\nfor (const file of process.argv.slice(2)) fs.appendFileSync(file, "// formatted\\n");\n');
  const env = { ...fixture.env, GHOST_FORMAT_COMMAND: `${process.execPath} ${format}` };
  const config = loadConfig(env, fixture.root);
  let published;
  const result = await runNight(config, { publish: async (_, job) => ((published = job.sha), pass()) });

  assert.equal(result.progress.files[TARGET].status, "done");
  const git = (...args) => execFileSync(findExecutable("git"), args, { cwd: join(config.stateDir, "ghost-worktree") }).toString();
  assert.match(git("log", "-1", "--format=%s"), /^Formatted /);
  assert.equal(git("rev-parse", "HEAD").trim(), published, "the formatted commit is the one published");
  assert.match(git("show", `HEAD:${TARGET}`), /formatted/);
});

test("a shift with nothing left to migrate keeps its hours instead of ending early", async () => {
  const { config } = createFixture({ MIGRATION_SCOPE: "ghost/nothing-here", SHIFT_HOURS: "0.0006", BLOCKED_WAIT_SECONDS: "1" });
  const { runShift } = await import("../src/shift.js");
  const started = Date.now();
  const result = await runShift(config);

  assert.ok(Date.now() - started >= 2000, "the shift lasted its full time");
  assert.equal(result.shift.ended, "the shift's time was up");
  assert.ok(logSteps(result.log).some((entry) => entry.step === "shift.idle"));
  assert.match(result.message, /Nothing left to migrate from/);
});
