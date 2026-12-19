// Push the branch, open one PR on the fork, and read the SonarQube Cloud quality gate for it.
import { setTimeout as sleep } from "node:timers/promises";
import { branchFor, git, worktreePath } from "./ghost.js";
import { run } from "./process.js";

export function remoteMatches(url, repo) {
  const path = url.trim().replace(/\.git$/, "").toLowerCase();
  const name = repo.toLowerCase();
  return [`git@github.com:${name}`, `https://github.com/${name}`, `ssh://git@github.com/${name}`].includes(path);
}

async function gh(config, args) {
  const env = config.ghToken ? { ...process.env, GH_TOKEN: config.ghToken } : process.env;
  const result = await run("gh", args, { env });
  if (result.code !== 0) throw new Error(`gh ${args[0]} ${args[1]} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

async function findPullRequest(config, branch) {
  const args = ["pr", "list", "--repo", config.forkRepo, "--head", branch, "--state", "open", "--json", "number,url"];
  return JSON.parse(await gh(config, args))[0];
}

async function openPullRequest(config, file) {
  const path = worktreePath(config);
  const branch = branchFor(file);
  const url = (await git(path, ["remote", "get-url", "--push", "origin"])).stdout;
  if (!remoteMatches(url, config.forkRepo)) throw new Error(`origin of the Ghost clone is not ${config.forkRepo}`);
  await git(path, ["push", "origin", `${branch}:${branch}`]);
  const existing = await findPullRequest(config, branch);
  if (existing) return existing;
  await gh(config, [
    "pr", "create",
    "--repo", config.forkRepo,
    "--base", config.baseBranch,
    "--head", branch,
    "--title", `Migrated ${file} from moment to Luxon`,
    "--body", "Opened by the Night Shift agents. Unit tests passed locally. Not merged automatically.",
  ]);
  return findPullRequest(config, branch);
}

async function sonarGet(config, fetchImpl, endpoint, query) {
  const url = new URL(endpoint, config.sonarUrl);
  url.search = new URLSearchParams(query).toString();
  const response = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${config.sonarToken}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`SonarQube Cloud answered ${response.status} for ${endpoint}`);
  return response.json();
}

// Waits for the analysis of exactly `sha`, so an older result is never read as this attempt's.
export async function waitForGate(config, { number, sha }, { fetchImpl = fetch, pollMs = 15_000 } = {}) {
  const deadline = Date.now() + config.gateTimeoutMs;
  const project = config.sonarProjectKey;
  do {
    const list = await sonarGet(config, fetchImpl, "/api/project_pull_requests/list", { project });
    const analysed = list.pullRequests.find((entry) => entry.key === String(number));
    if (analysed?.commit?.sha === sha) {
      const query = { projectKey: project, pullRequest: String(number) };
      const { projectStatus } = await sonarGet(config, fetchImpl, "/api/qualitygates/project_status", query);
      if (projectStatus.status === "OK") return { verdict: "pass" };
      if (projectStatus.status === "ERROR") {
        const failed = projectStatus.conditions.filter((c) => c.status === "ERROR").map((c) => c.metricKey);
        return { verdict: "fail", reason: `Quality gate failed: ${failed.join(", ")}` };
      }
    }
    await sleep(pollMs);
  } while (Date.now() < deadline);
  throw new Error(`No quality gate result for PR ${number} within the timeout`);
}

export async function publishAndGate(config, { file }) {
  const pr = await openPullRequest(config, file);
  const sha = (await git(worktreePath(config), ["rev-parse", "HEAD"])).stdout.trim();
  const gate = await waitForGate(config, { number: pr.number, sha });
  return { ...gate, pr: pr.url };
}
