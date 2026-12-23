import { homedir } from "node:os";
import { join, resolve } from "node:path";

const words = (text) => text.split(" ").filter(Boolean);

const DEFAULT_SCOPE = "ghost/core/server ghost/core/frontend ghost/test/unit clients/admin/src";

function positiveNumber(env, name, fallback) {
  const value = Number(env[name]?.trim() || fallback);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  return value;
}

function positiveInteger(env, name, fallback) {
  const value = positiveNumber(env, name, fallback);
  if (!Number.isInteger(value)) throw new Error(`${name} must be a positive whole number`);
  return value;
}

export function loadConfig(env, root) {
  const text = (name, fallback = "") => env[name]?.trim() || fallback;
  // A command set to an empty string is skipped, so `??` and not `||`.
  const command = (name, fallback) => words(env[name] ?? fallback);
  const flag = (name, fallback) => text(name, fallback).toLowerCase() === "true";
  const seconds = (name) => positiveInteger(env, name, 900) * 1000;
  const forkRepo = text("GHOST_FORK_REPO", "Yash-Padiya/TryGhost-Ghost");
  if (forkRepo.toLowerCase() === "tryghost/ghost") throw new Error("GHOST_FORK_REPO must be your fork, never TryGhost/Ghost");

  return {
    forkRepo,
    baseBranch: text("GHOST_BASE_BRANCH", "main"),
    repoPath: resolve(root, text("GHOST_REPO_PATH", "../TryGhost-Ghost")),
    packageDirs: words(text("GHOST_PACKAGE_DIRS", "ghost clients/admin")),
    scope: words(text("MIGRATION_SCOPE", DEFAULT_SCOPE)),
    // Holds the Node and pnpm that Ghost needs. It is put first on PATH when it exists.
    toolDir: resolve(root, text("GHOST_TOOL_DIR", join(homedir(), ".local", "opt", "node24", "bin"))),
    installCommand: command("GHOST_INSTALL_COMMAND", "pnpm install --frozen-lockfile"),
    buildCommand: command("GHOST_BUILD_COMMAND", "pnpm build:assets"),
    testCommand: words(text("GHOST_TEST_COMMAND", "pnpm vitest run")),
    typecheckCommand: command("GHOST_TYPECHECK_COMMAND", "pnpm nx run {package}:test:types"),
    // Ghost's own lints, run on the one file. Empty skips one.
    boundariesCommand: command("GHOST_BOUNDARIES_COMMAND", "pnpm lint:boundaries"),
    oxlintCommand: command("GHOST_OXLINT_COMMAND", "pnpm lint:oxlint"),
    // Ghost's formatter, run on the changed files before the checks. Empty skips it.
    formatCommand: command("GHOST_FORMAT_COMMAND", "pnpm exec oxfmt"),
    tirionBin: text("TIRION_BIN", "tirion"),
    codeReview: flag("CODE_REVIEW", "true"),
    ghToken: text("GH_TOKEN"),
    sonarToken: text("SONAR_TOKEN"),
    sonarUrl: text("SONAR_HOST_URL", "https://sonarcloud.io"),
    sonarProjectKey: text("SONAR_GHOST_PROJECT_KEY", "Yash-Padiya_TryGhost-Ghost"),
    discordWebhook: text("DISCORD_WEBHOOK_URL"),
    maxAttempts: positiveInteger(env, "MAX_ATTEMPTS", 3),
    maxFiles: positiveInteger(env, "MAX_FILES_PER_RUN", 5),
    shiftMs: positiveNumber(env, "SHIFT_HOURS", 6) * 3_600_000,
    blockedWaitMs: positiveInteger(env, "BLOCKED_WAIT_SECONDS", 300) * 1000,
    retryLimit: positiveInteger(env, "RETRY_LIMIT", 4),
    retryDelayMs: positiveInteger(env, "RETRY_DELAY_SECONDS", 30) * 1000,
    tirionTimeoutMs: seconds("TIRION_TIMEOUT_SECONDS"),
    testTimeoutMs: seconds("TEST_TIMEOUT_SECONDS"),
    gateTimeoutMs: seconds("SONAR_GATE_TIMEOUT_SECONDS"),
    dryRun: text("DRY_RUN", "true").toLowerCase() !== "false",
    autoMerge: flag("AUTO_MERGE", "true"),
    pushLogs: flag("PUSH_LOGS", "true"),
    projectDir: resolve(root),
    runsDir: resolve(root, text("RUNS_DIR", "runs")),
    stateDir: resolve(root, text("STATE_DIR", ".state")),
  };
}
