// A tiny fake Ghost repo and a fake Tirion, so the team runs without a model or a network.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/config.js";
import { findExecutable } from "../src/process.js";

export const TARGET = "ghost/core/server/dates.js";

const FAKE_TIRION = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const root = args[args.indexOf("--cd") + 1];
const file = /^File: (.+)$/m.exec(args.at(-1))[1];
fs.appendFileSync(__dirname + "/calls.log", file + "\\n");
fs.writeFileSync(root + "/" + file, "module.exports = () => 2026;\\n");
if (fs.existsSync(__dirname + "/touch-other")) fs.writeFileSync(root + "/extra.txt", "no\\n");
`;

function write(root, path, content) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

export function createFixture(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), "nightshift-"));
  const repo = join(root, "ghost-repo");
  write(repo, TARGET, "const moment = require('moment');\nmodule.exports = () => moment().year();\n");
  write(
    repo,
    "ghost/test/unit/server/dates.test.js",
    "const test = require('node:test');\nconst assert = require('node:assert');\n" +
      "test('year', () => assert.strictEqual(require('../../../core/server/dates')(), 2026));\n",
  );
  const git = (...args) => execFileSync(findExecutable("git"), args, { cwd: repo });
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("config", "commit.gpgsign", "false");
  git("add", ".");
  git("commit", "--quiet", "-m", "Added fixture");

  write(root, "bin/tirion", FAKE_TIRION);
  chmodSync(join(root, "bin/tirion"), 0o755);

  const env = {
    GHOST_REPO_PATH: repo,
    GHOST_INSTALL_COMMAND: "",
    GHOST_TEST_COMMAND: `${process.execPath} --test`,
    TIRION_BIN: join(root, "bin/tirion"),
    DRY_RUN: "false",
    MAX_ATTEMPTS: "2",
    ...overrides,
  };
  return { root, repo, env, config: loadConfig(env, root) };
}
