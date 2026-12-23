import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { createLog } from "../src/log.js";
import { mergePullRequest, publishAndGate, remoteMatches, waitForGate } from "../src/publish.js";
import { isTemporary } from "../src/retry.js";
import { latestDue, tick } from "../src/schedule.js";
import { missingTools } from "../src/process.js";
import { workedMs } from "../src/report.js";
import { openShift, shiftPath } from "../src/shift.js";
import { parseResult, recordUsage, usageLines, usageSince } from "../src/usage.js";

const tempDir = () => mkdtempSync(join(tmpdir(), "nightshift-unit-"));

test("a restarted shift gets back the time it was stopped", () => {
  const config = { stateDir: tempDir(), dryRun: false, shiftMs: 600_000 };
  const saved = {
    id: "s",
    startedAt: "2026-12-22T12:47:00.000Z",
    deadline: "2026-12-22T12:57:00.000Z",
    lastSeenAt: "2026-12-22T12:49:00.000Z",
    interruptions: [],
    finished: false,
  };
  writeFileSync(shiftPath(config), JSON.stringify(saved));
  const events = [];
  const now = new Date("2026-12-22T16:18:00.000Z");
  const shift = openShift(config, (step, data) => events.push({ step, ...data }), now);
  // 2 minutes were worked before the stop, so 8 minutes are left after the restart.
  assert.equal(shift.deadline, "2026-12-22T16:26:00.000Z");
  assert.equal(events[0].step, "shift.resumed");
  assert.equal(workedMs(shift, new Date("2026-12-22T16:26:00.000Z")), 600_000);
});

test("a finished shift is not resumed, a new one gets the full length", () => {
  const config = { stateDir: tempDir(), dryRun: false, shiftMs: 600_000 };
  writeFileSync(shiftPath(config), JSON.stringify({ id: "old", deadline: "2026-12-22T12:57:00.000Z", interruptions: [], finished: true }));
  const now = new Date("2026-12-22T16:18:00.000Z");
  const shift = openShift(config, () => {}, now);
  assert.equal(shift.deadline, "2026-12-22T16:28:00.000Z");
  assert.deepEqual(shift.interruptions, []);
});

test("tokens of each Tirion run are added up for the report", () => {
  const config = { stateDir: tempDir() };
  const usage = { input_tokens: 1000, output_tokens: 50, cached_input_tokens: 400, estimated_usd_micros: 2500 };
  const stdout = JSON.stringify({ schema_version: 1, final_text: "VERDICT: APPROVE", effective_model: "m", usage: { session: usage } });
  const { answer, report } = parseResult(stdout);
  assert.equal(answer, "VERDICT: APPROVE");
  recordUsage(config, { role: "fixer", file: "a/b.js", attempt: 1, ms: 2000, exitCode: 0 }, report);
  recordUsage(config, { role: "review", file: "a/b.js", attempt: 1, ms: 2000, exitCode: 143 }, parseResult("").report);

  const text = usageLines(usageSince(config, "2000")).join("\n");
  assert.match(text, /2 runs of Tirion, 1,050 tokens \(1,000 in, 50 out\)/);
  assert.match(text, /400 read from cache/);
  assert.match(text, /\$0\.0025 at list prices/);
  assert.match(text, /1 of the runs stopped before reporting tokens/);
});

test("tools that are not installed are named before a run", () => {
  assert.deepEqual(missingTools([process.execPath, "no-such-tool", undefined, "no-such-tool"]), ["no-such-tool"]);
});

test("the upstream Ghost repository is refused", () => {
  assert.throws(() => loadConfig({ GHOST_FORK_REPO: "TryGhost/Ghost" }, "/x"), /never TryGhost/);
  assert.equal(remoteMatches("git@github.com:me/TryGhost-Ghost.git\n", "me/TryGhost-Ghost"), true);
  assert.equal(remoteMatches("https://github.com/TryGhost/Ghost", "me/TryGhost-Ghost"), false);
});

test("secrets never reach the log", () => {
  const log = createLog(tempDir(), ["s3cret-value", ""]);
  log("x", { reason: "token s3cret-value rejected" });
  assert.doesNotMatch(readFileSync(log.file, "utf8"), /s3cret-value/);
});

test("the gate is read only for the pushed commit", async () => {
  const config = loadConfig({ SONAR_TOKEN: "t" }, "/x");
  const shas = ["old", "new"];
  const issue = { rule: "javascript:S1481", component: "p:ghost/core/a.js", line: 4, message: "Remove it." };
  const fetchImpl = async (url) => {
    let body = { projectStatus: { status: "ERROR", conditions: [{ status: "ERROR", metricKey: "new_coverage" }] } };
    if (url.pathname.endsWith("/list")) body = { pullRequests: [{ key: "7", commit: { sha: shas.shift() } }] };
    if (url.pathname === "/api/issues/search") {
      assert.equal(url.searchParams.get("pullRequest"), "7");
      body = { issues: [issue] };
    }
    return { ok: true, json: async () => body };
  };
  const gate = await waitForGate(config, { number: 7, sha: "new" }, { fetchImpl, pollMs: 1 });
  assert.deepEqual(gate, {
    verdict: "fail",
    gate: "failed",
    reason: "Quality gate failed: new_coverage\n- javascript:S1481 ghost/core/a.js:4: Remove it.",
  });
  assert.equal(shas.length, 0);
});

// Fake gh and git, so publishing runs without GitHub.
function publishing(env, { verdict = "pass", prs = [], mergeError } = {}) {
  const config = loadConfig({ GHOST_FORK_REPO: "me/Ghost", ...env }, "/x");
  const calls = [];
  const open = { number: 7, url: "u", state: "OPEN", headRefOid: "abc", isCrossRepository: false };
  const gh = async (_config, args) => {
    calls.push(args.join(" "));
    if (args[1] === "merge" && mergeError) throw new Error(mergeError);
    return args[1] === "list" ? JSON.stringify([...prs, open]) : "";
  };
  const gitRun = async (_path, args) => {
    calls.push(args.join(" "));
    return { stdout: args[0] === "remote" ? "git@github.com:me/Ghost.git\n" : "abc\n" };
  };
  const deps = { gh, gitRun, gate: async () => ({ verdict }) };
  const publish = (sha = "abc") => publishAndGate(config, { file: "a.js", sha }, deps);
  const merges = () => calls.filter((call) => call.startsWith("pr merge"));
  return { publish, calls, merges, config, gh };
}

test("AUTO_MERGE is on unless it is set to false", () => {
  assert.equal(loadConfig({}, "/x").autoMerge, true);
  assert.equal(loadConfig({ AUTO_MERGE: "false" }, "/x").autoMerge, false);
});

test("with AUTO_MERGE=false a green PR stays open", async () => {
  const { publish, merges } = publishing({ AUTO_MERGE: "false" });
  assert.deepEqual(await publish(), { verdict: "pass", pr: "u", number: 7, sha: "abc" });
  assert.deepEqual(merges(), []);
});

test("AUTO_MERGE merges only the tested commit, only into the fork", async () => {
  const { publish, merges, config, gh } = publishing({ AUTO_MERGE: "true" });
  assert.deepEqual(await publish(), { verdict: "pass", pr: "u", number: 7, sha: "abc" });
  assert.deepEqual(await mergePullRequest(config, { number: 7, sha: "abc" }, { gh }), { merged: true });
  assert.deepEqual(merges(), ["pr merge 7 --repo me/Ghost --squash --match-head-commit abc"]);
  await assert.rejects(publish("older"), /moved after its tests/);
  assert.equal(merges().length, 1);
});

test("a failed gate is never merged", async () => {
  const { publish, merges } = publishing({ AUTO_MERGE: "true" }, { verdict: "fail" });
  assert.equal((await publish()).verdict, "fail");
  assert.deepEqual(merges(), []);
});

test("a refused merge leaves the PR open without stopping the night", async () => {
  const { config, gh } = publishing({ AUTO_MERGE: "true" }, { mergeError: "branch is protected" });
  const result = await mergePullRequest(config, { number: 7, sha: "abc" }, { gh });
  assert.equal(result.merged, false);
  assert.match(result.reason, /branch is protected/);
});

test("a commit merged before a restart is not published again", async () => {
  const merged = { number: 6, url: "m", state: "MERGED", headRefOid: "abc", isCrossRepository: false };
  const { publish, calls } = publishing({ AUTO_MERGE: "true" }, { prs: [merged] });
  assert.deepEqual(await publish(), { verdict: "pass", gate: "passed", pr: "m", merged: true });
  assert.ok(!calls.some((call) => call.startsWith("push") || call.startsWith("pr create")));
});

test("the gate wait stops at the shift's deadline instead of its own timeout", async () => {
  const config = loadConfig({ SONAR_TOKEN: "t", SONAR_GATE_TIMEOUT_SECONDS: "900" }, "/x");
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return { ok: true, status: 200, json: async () => ({ pullRequests: [] }) };
  };
  await assert.rejects(
    waitForGate(config, { number: 7, sha: "abc", deadline: Date.now() }, { fetchImpl, pollMs: 1 }),
    /before the shift's time ran out/,
  );
  assert.equal(calls, 1);
});

test("a SonarQube request that hangs does not hold the gate past the deadline", async () => {
  const config = loadConfig({ SONAR_TOKEN: "t", SONAR_GATE_TIMEOUT_SECONDS: "900" }, "/x");
  const fetchImpl = () => new Promise(() => {});
  const started = Date.now();
  await assert.rejects(
    waitForGate(config, { number: 7, sha: "abc", deadline: Date.now() + 50 }, { fetchImpl, pollMs: 1 }),
    /before the shift's time ran out/,
  );
  assert.ok(Date.now() - started < 1000);
});

test("a temporary SonarQube error is retried, a refused token is not", async () => {
  const config = loadConfig({ SONAR_TOKEN: "t" }, "/x");
  config.retryDelayMs = 1;
  const statuses = [503, 429];
  const fetchImpl = async (url) => {
    const status = statuses.shift();
    const body = url.pathname.endsWith("/list")
      ? { pullRequests: [{ key: "7", commit: { sha: "abc" } }] }
      : { projectStatus: { status: "OK" } };
    return { ok: status === undefined, status, json: async () => body };
  };
  const retries = [];
  const onRetry = (details) => retries.push(details.reason);
  const gate = await waitForGate(config, { number: 7, sha: "abc", onRetry }, { fetchImpl });
  assert.deepEqual(gate, { verdict: "pass", gate: "passed" });
  assert.equal(retries.length, 2);

  statuses.push(401);
  await assert.rejects(waitForGate(config, { number: 7, sha: "abc", onRetry }, { fetchImpl }), /answered 401/);
  assert.equal(retries.length, 2);
});

test("real messages from git, gh and fetch with no network are temporary", () => {
  const messages = [
    "gh pr list failed: error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com",
    "git ls-remote failed: fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com",
    "fetch failed",
  ];
  for (const message of messages) assert.equal(isTemporary(new Error(message)), true, message);
});

test("a PR created just before a lost connection is not created twice", async () => {
  const config = loadConfig({ GHOST_FORK_REPO: "me/Ghost", AUTO_MERGE: "false" }, "/x");
  config.retryDelayMs = 1;
  const prs = [];
  let creates = 0;
  const gh = async (_config, args) => {
    if (args[1] === "list") return JSON.stringify(prs);
    creates += 1;
    prs.push({ number: 7, url: "u", state: "OPEN", headRefOid: "abc", isCrossRepository: false });
    throw new Error("gh pr create failed: HTTP 502");
  };
  const gitRun = async (_path, args) => ({ stdout: args[0] === "remote" ? "git@github.com:me/Ghost.git" : "abc" });
  const deps = { gh, gitRun, gate: async () => ({ verdict: "pass" }) };

  assert.deepEqual(await publishAndGate(config, { file: "a.js", sha: "abc" }, deps), { verdict: "pass", pr: "u", number: 7, sha: "abc" });
  assert.equal(creates, 1);
});

test("the night runs once per day, and a blocked night is tried again", async () => {
  const config = loadConfig({}, tempDir());
  assert.equal(latestDue(new Date("2026-12-19T01:59:00Z")).toISOString(), "2026-12-18T02:00:00.000Z");
  let blocked = true;
  let runs = 0;
  const night = async () => {
    runs += 1;
    return { blocked };
  };
  const at = (time) => tick(config, night, new Date(time));
  await at("2026-12-19T02:05:00Z");
  blocked = false;
  await at("2026-12-19T02:20:00Z");
  const third = await at("2026-12-19T03:00:00Z");
  assert.equal(runs, 2);
  assert.equal(third.ran, false);
});
