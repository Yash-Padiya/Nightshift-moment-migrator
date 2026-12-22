// Push the branch, open one PR on the fork and read its SonarQube Cloud quality gate (the Reviewer),
// then merge exactly the commit that passed (the Merger).
import { setTimeout as sleep } from "node:timers/promises";
import { branchFor, git, worktreePath } from "./ghost.js";
import { run } from "./process.js";
import { withRetry } from "./retry.js";

export function remoteMatches(url, repo) {
  const path = url.trim().replace(/\.git$/, "").toLowerCase();
  const name = repo.toLowerCase();
  return [`git@github.com:${name}`, `https://github.com/${name}`, `ssh://git@github.com/${name}`].includes(path);
}

async function runGh(config, args) {
  const env = config.ghToken ? { ...process.env, GH_TOKEN: config.ghToken } : process.env;
  const result = await run("gh", args, { env });
  const detail = result.timedOut ? "timed out" : result.stderr.trim();
  if (result.code !== 0) throw new Error(`gh ${args[0]} ${args[1]} failed: ${detail}`);
  return result.stdout;
}

// The fork's own PRs from this branch into the base branch. A same-named branch in another
// repository is ignored.
async function listPullRequests(config, gh, branch) {
  const args = [
    "pr", "list",
    "--repo", config.forkRepo,
    "--head", branch,
    "--base", config.baseBranch,
    "--state", "all",
    "--json", "number,url,state,headRefOid,isCrossRepository",
  ];
  return JSON.parse(await gh(config, args)).filter((pr) => !pr.isCrossRepository);
}

async function openPullRequest(config, file, { gh, gitRun, onRetry }) {
  const path = worktreePath(config);
  const branch = branchFor(file);
  const url = (await gitRun(path, ["remote", "get-url", "--push", "origin"])).stdout;
  if (!remoteMatches(url, config.forkRepo)) throw new Error(`origin of the Ghost clone is not ${config.forkRepo}`);
  await withRetry(config, () => gitRun(path, ["push", "origin", `${branch}:${branch}`]), { onRetry });
  const findOpen = async () => (await listPullRequests(config, gh, branch)).find((pr) => pr.state === "OPEN");
  const merging = config.autoMerge ? "Merged automatically if the quality gate passes." : "Not merged automatically.";
  // Looking first on every try means a create whose answer was lost is not repeated.
  const findOrCreate = async () => {
    const existing = await findOpen();
    if (existing) return existing;
    await gh(config, [
      "pr", "create",
      "--repo", config.forkRepo,
      "--base", config.baseBranch,
      "--head", branch,
      "--title", `Migrated ${file} from moment to Luxon`,
      "--body", `Opened by the Night Shift agents. Unit tests passed locally. ${merging}`,
    ]);
    return findOpen();
  };
  return withRetry(config, findOrCreate, { onRetry });
}

function sonarGet(config, { fetchImpl, onRetry }, endpoint, query) {
  const url = new URL(endpoint, config.sonarUrl);
  url.search = new URLSearchParams(query).toString();
  const once = async () => {
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${config.sonarToken}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`SonarQube Cloud answered ${response.status} for ${endpoint}`);
    return response.json();
  };
  return withRetry(config, once, { onRetry });
}

// One line per open issue on the PR, so the Fixer is told what to repair.
async function openIssues(config, sonar, number) {
  const query = { componentKeys: config.sonarProjectKey, pullRequest: String(number), resolved: "false", ps: "50" };
  const { issues } = await sonarGet(config, sonar, "/api/issues/search", query);
  return issues.map((issue) => {
    const file = issue.component.slice(issue.component.indexOf(":") + 1);
    const location = issue.line ? `${file}:${issue.line}` : file;
    return `- ${issue.rule} ${location}: ${issue.message}`;
  });
}

const TIME_UP = Symbol("time up");

// Settles by `until` even when a request hangs or a retry waits longer than the time left.
async function beforeUntil(until, work) {
  const stop = new AbortController();
  const expiry = sleep(Math.max(0, until - Date.now()), undefined, { signal: stop.signal }).then(
    () => TIME_UP,
    () => TIME_UP,
  );
  try {
    return await Promise.race([work(), expiry]);
  } finally {
    stop.abort();
  }
}

// Waits for the analysis of exactly `sha`, so an older result is never read as this attempt's.
export async function waitForGate(config, { number, sha, onRetry, deadline = Infinity }, { fetchImpl = fetch, pollMs = 15_000 } = {}) {
  const sonar = { fetchImpl, onRetry };
  // Stop at the gate timeout or the shift's deadline, whichever comes first.
  const until = Math.min(Date.now() + config.gateTimeoutMs, deadline);
  const project = config.sonarProjectKey;
  const poll = async () => {
    const list = await sonarGet(config, sonar, "/api/project_pull_requests/list", { project });
    const analysed = list.pullRequests.find((entry) => entry.key === String(number));
    if (analysed?.commit?.sha !== sha) return undefined;
    const query = { projectKey: project, pullRequest: String(number) };
    const { projectStatus } = await sonarGet(config, sonar, "/api/qualitygates/project_status", query);
    if (projectStatus.status === "OK") return { verdict: "pass", gate: "passed" };
    if (projectStatus.status !== "ERROR") return undefined;
    const failed = projectStatus.conditions.filter((c) => c.status === "ERROR").map((c) => c.metricKey);
    const summary = `Quality gate failed: ${failed.join(", ")}`;
    const issues = await openIssues(config, sonar, number);
    return { verdict: "fail", gate: "failed", reason: [summary, ...issues].join("\n") };
  };
  do {
    const result = await beforeUntil(until, poll);
    if (result === TIME_UP) break;
    if (result) return result;
    const left = until - Date.now();
    if (left > 0) await sleep(Math.min(pollMs, left));
  } while (Date.now() < until);
  if (Date.now() >= deadline) throw new Error(`No quality gate result for PR ${number} before the shift's time ran out`);
  throw new Error(`No quality gate result for PR ${number} within the timeout`);
}

// A failed merge leaves the green PR for a person instead of stopping the night.
export async function mergePullRequest(config, { number, sha, onRetry }, { gh = runGh } = {}) {
  const args = ["pr", "merge", String(number), "--repo", config.forkRepo, "--squash", "--match-head-commit", sha];
  try {
    await withRetry(config, () => gh(config, args), { onRetry });
    return { merged: true };
  } catch (error) {
    return { merged: false, reason: `Auto-merge failed, PR left open: ${error.message}` };
  }
}

// `sha` is the commit the unit tests passed on. The gate and the merge are held to the same one.
export async function publishAndGate(config, { file, sha, onRetry, deadline }, { gh = runGh, gitRun = git, gate = waitForGate } = {}) {
  const head = (await gitRun(worktreePath(config), ["rev-parse", "HEAD"])).stdout.trim();
  if (head !== sha) throw new Error(`The branch moved after its tests ran: tested ${sha}, found ${head}`);

  // A run killed just after merging must not push or open the PR again.
  const earlier = await withRetry(config, () => listPullRequests(config, gh, branchFor(file)), { onRetry });
  const done = earlier.find((pr) => pr.state === "MERGED" && pr.headRefOid === sha);
  if (done) return { verdict: "pass", gate: "passed", pr: done.url, merged: true };

  const pr = await openPullRequest(config, file, { gh, gitRun, onRetry });
  const result = await gate(config, { number: pr.number, sha, onRetry, deadline });
  return { ...result, pr: pr.url, number: pr.number, sha };
}
