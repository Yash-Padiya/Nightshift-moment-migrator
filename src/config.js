import { resolve } from "node:path";

const words = (text) => text.split(" ").filter(Boolean);

function positiveInteger(env, name, fallback) {
  const value = Number(env[name]?.trim() || fallback);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive whole number`);
  return value;
}

export function loadConfig(env, root) {
  const text = (name, fallback = "") => env[name]?.trim() || fallback;
  const seconds = (name) => positiveInteger(env, name, 900) * 1000;
  const forkRepo = text("GHOST_FORK_REPO", "Yash-Padiya/TryGhost-Ghost");
  if (forkRepo.toLowerCase() === "tryghost/ghost") throw new Error("GHOST_FORK_REPO must be your fork, never TryGhost/Ghost");

  return {
    forkRepo,
    baseBranch: text("GHOST_BASE_BRANCH", "main"),
    repoPath: resolve(root, text("GHOST_REPO_PATH", "../TryGhost-Ghost")),
    packageDir: text("GHOST_PACKAGE_DIR", "ghost"),
    scope: text("MIGRATION_SCOPE", "ghost/core/server"),
    installCommand: words(env.GHOST_INSTALL_COMMAND ?? "pnpm install --frozen-lockfile"),
    buildCommand: words(env.GHOST_BUILD_COMMAND ?? "pnpm build:assets"),
    testCommand: words(text("GHOST_TEST_COMMAND", "pnpm vitest run")),
    tirionBin: text("TIRION_BIN", "tirion"),
    ghToken: text("GH_TOKEN"),
    sonarToken: text("SONAR_TOKEN"),
    sonarUrl: text("SONAR_HOST_URL", "https://sonarcloud.io"),
    sonarProjectKey: text("SONAR_GHOST_PROJECT_KEY", "Yash-Padiya_TryGhost-Ghost"),
    maxAttempts: positiveInteger(env, "MAX_ATTEMPTS", 3),
    maxFiles: positiveInteger(env, "MAX_FILES_PER_RUN", 5),
    retryLimit: positiveInteger(env, "RETRY_LIMIT", 4),
    retryDelayMs: positiveInteger(env, "RETRY_DELAY_SECONDS", 30) * 1000,
    tirionTimeoutMs: seconds("TIRION_TIMEOUT_SECONDS"),
    testTimeoutMs: seconds("TEST_TIMEOUT_SECONDS"),
    gateTimeoutMs: seconds("SONAR_GATE_TIMEOUT_SECONDS"),
    dryRun: text("DRY_RUN", "true").toLowerCase() !== "false",
    autoMerge: text("AUTO_MERGE", "true").toLowerCase() === "true",
    runsDir: resolve(root, text("RUNS_DIR", "runs")),
    stateDir: resolve(root, text("STATE_DIR", ".state")),
  };
}
