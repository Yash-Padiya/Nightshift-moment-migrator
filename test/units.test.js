import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";
import { createLog } from "../src/log.js";
import { remoteMatches, waitForGate } from "../src/publish.js";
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
  const fetchImpl = async (url) => {
    const body = url.pathname.endsWith("/list")
      ? { pullRequests: [{ key: "7", commit: { sha: shas.shift() } }] }
      : { projectStatus: { status: "ERROR", conditions: [{ status: "ERROR", metricKey: "new_coverage" }] } };
    return { ok: true, json: async () => body };
  };
  const gate = await waitForGate(config, { number: 7, sha: "new" }, { fetchImpl, pollMs: 1 });
  assert.deepEqual(gate, { verdict: "fail", reason: "Quality gate failed: new_coverage" });
  assert.equal(shas.length, 0);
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
