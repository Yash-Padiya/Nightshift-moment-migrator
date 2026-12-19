import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runNight } from "../src/night.js";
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
  for (const step of ["fix.started", "fix.finished", "check.started", "check.finished", "night.finished"]) {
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

  assert.equal(result.blocked, true);
  assert.equal(result.progress.files[TARGET].status, "in-progress");
  assert.equal(result.progress.files[TARGET].attempts, 0);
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
