// Push the branch, open one PR on the fork, read its SonarQube Cloud quality gate and, when
// AUTO_MERGE is on, merge exactly the commit that passed.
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

// Waits for the analysis of exactly `sha`, so an older result is never read as this attempt's.
export async function waitForGate(config, { number, sha, onRetry }, { fetchImpl = fetch, pollMs = 15_000 } = {}) {
  const sonar = { fetchImpl, onRetry };
  const deadline = Date.now() + config.gateTimeoutMs;
  const project = config.sonarProjectKey;
  do {
    const list = await sonarGet(config, sonar, "/api/project_pull_requests/list", { project });
    const analysed = list.pullRequests.find((entry) => entry.key === String(number));
    if (analysed?.commit?.sha === sha) {
      const query = { projectKey: project, pullRequest: String(number) };
      const { projectStatus } = await sonarGet(config, sonar, "/api/qualitygates/project_status", query);
      if (projectStatus.status === "OK") return { verdict: "pass" };
      if (projectStatus.status === "ERROR") {
        const failed = projectStatus.conditions.filter((c) => c.status === "ERROR").map((c) => c.metricKey);
        const summary = `Quality gate failed: ${failed.join(", ")}`;
        const issues = await openIssues(config, sonar, number);
        return { verdict: "fail", reason: [summary, ...issues].join("\n") };
      }
    }
    await sleep(pollMs);
  } while (Date.now() < deadline);
  throw new Error(`No quality gate result for PR ${number} within the timeout`);
}

// A failed merge leaves the green PR for a person instead of stopping the night.
async function merge(config, gh, { number, sha }) {
  const args = ["pr", "merge", String(number), "--repo", config.forkRepo, "--squash", "--match-head-commit", sha];
  try {
    await withRetry(config, () => gh(config, args));
    return { merged: true };
  } catch (error) {
    return { merged: false, reason: `Auto-merge failed, PR left open: ${error.message}` };
  }
}

// `sha` is the commit the unit tests passed on. The gate and the merge are held to the same one.
export async function publishAndGate(config, { file, sha, onRetry }, { gh = runGh, gitRun = git, gate = waitForGate } = {}) {
  const head = (await gitRun(worktreePath(config), ["rev-parse", "HEAD"])).stdout.trim();
  if (head !== sha) throw new Error(`The branch moved after its tests ran: tested ${sha}, found ${head}`);

  // A run killed just after merging must not push or open the PR again.
  const earlier = await withRetry(config, () => listPullRequests(config, gh, branchFor(file)), { onRetry });
  const done = earlier.find((pr) => pr.state === "MERGED" && pr.headRefOid === sha);
  if (done) return { verdict: "pass", pr: done.url, merged: true };

  const pr = await openPullRequest(config, file, { gh, gitRun, onRetry });
  const result = await gate(config, { number: pr.number, sha, onRetry });
  if (result.verdict !== "pass" || !config.autoMerge) return { ...result, pr: pr.url };
  return { ...result, ...(await merge(config, gh, { number: pr.number, sha })), pr: pr.url };
}
