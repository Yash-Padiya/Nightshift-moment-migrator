import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { createLog } from "../src/log.js";
import { publishAndGate, remoteMatches, waitForGate } from "../src/publish.js";
import { isTemporary } from "../src/retry.js";
import { latestDue, tick } from "../src/schedule.js";

const tempDir = () => mkdtempSync(join(tmpdir(), "nightshift-unit-"));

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
  return { publish, calls, merges };
}

test("AUTO_MERGE is on unless it is set to false", () => {
  assert.equal(loadConfig({}, "/x").autoMerge, true);
  assert.equal(loadConfig({ AUTO_MERGE: "false" }, "/x").autoMerge, false);
});

test("with AUTO_MERGE=false a green PR stays open", async () => {
  const { publish, merges } = publishing({ AUTO_MERGE: "false" });
  assert.deepEqual(await publish(), { verdict: "pass", pr: "u" });
  assert.deepEqual(merges(), []);
});

test("AUTO_MERGE merges only the tested commit, only into the fork", async () => {
  const { publish, merges } = publishing({ AUTO_MERGE: "true" });
  assert.deepEqual(await publish(), { verdict: "pass", merged: true, pr: "u" });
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
  const { publish } = publishing({ AUTO_MERGE: "true" }, { mergeError: "branch is protected" });
  const result = await publish();
  assert.equal(result.verdict, "pass");
  assert.equal(result.merged, false);
  assert.match(result.reason, /branch is protected/);
});

test("a commit merged before a restart is not published again", async () => {
  const merged = { number: 6, url: "m", state: "MERGED", headRefOid: "abc", isCrossRepository: false };
  const { publish, calls } = publishing({ AUTO_MERGE: "true" }, { prs: [merged] });
  assert.deepEqual(await publish(), { verdict: "pass", pr: "m", merged: true });
  assert.ok(!calls.some((call) => call.startsWith("push") || call.startsWith("pr create")));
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
  assert.deepEqual(gate, { verdict: "pass" });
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

  assert.deepEqual(await publishAndGate(config, { file: "a.js", sha: "abc" }, deps), { verdict: "pass", pr: "u" });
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
