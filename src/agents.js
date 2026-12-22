// The Omega agents and the two workflows that connect them.
//
// Each file:  Fixer -> Reviewer -> Merger -> Scribe
// Each shift: Reporter -> Scribe
//
// Each agent's "model" is a fixed policy: call its one tool, then report the result. The language
// model work happens inside the tools, which run Tirion.
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
} from "@future-agi/omega-core";
import { functionModel, lastToolOutputs } from "@future-agi/omega-core/testing";
import { FileMemoryStore } from "@future-agi/omega-memory";
import { agent, tool } from "@future-agi/omega-sdk";
import { sendDiscord } from "./discord.js";
import { readJson, slugFor, writeJson } from "./files.js";
import { fixFile, reviewChange, syncBase, testFile } from "./ghost.js";
import { mergePullRequest } from "./publish.js";
import { stopsNight } from "./retry.js";
import { publishLogs } from "./scribe.js";

const MEMORY_SCOPE = { workspaceId: "nightshift" };

export async function lessonsFor(store, file) {
  const records = await store.list("workspace", MEMORY_SCOPE);
  return records.filter((record) => record.metadata?.file === file);
}

async function remember(store, { file, attempt }, reason) {
  const known = await lessonsFor(store, file);
  if (known.some((record) => record.metadata.attempt === attempt)) return;
  await store.put({
    ...MEMORY_SCOPE,
    scope: "workspace",
    kind: "lesson",
    content: `Attempt ${attempt}: ${reason}`,
    tags: ["luxon-migration"],
    importance: 0.5,
    metadata: { file, attempt },
  });
}

function policy(id, toolName) {
  return functionModel({
    id,
    respond: (request) => {
      const [result] = lastToolOutputs(request);
      if (result === undefined) return { toolCalls: [{ id: `${id}-call`, name: toolName, arguments: {} }] };
      return JSON.stringify(result.output);
    },
  });
}

// `members` are {id, name, instructions, toolName, description, execute}, run in order.
function buildWorkflow({ id, name, members, onEvent, onCheckpoint }) {
  const tools = new ToolRegistry();
  const providers = new ProviderRegistry();
  const team = members.map((member) => {
    const model = policy(`${member.id}-policy`, member.toolName);
    providers.register(model);
    tools.register(tool({ name: member.toolName, description: member.description, inputSchema: {}, execute: member.execute }));
    return agent({
      id: member.id,
      name: member.name,
      instructions: member.instructions,
      model: model.id,
      tools: [member.toolName],
    });
  });
  const workflow = defineWorkflow({
    id,
    name,
    steps: [inputStep("input"), ...team.map((one, index) => agentStep(members[index].id, one)), outputStep("final")],
  });
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools, providers }),
    agents: team.map((one) => one.spec),
    onEvent,
    onCheckpoint,
  });
  return { workflow: workflow.workflow, runner };
}

const failed = (outcome) => outcome?.verdict === "blocked" || outcome?.verdict === "error";

// `job` is {file, attempt}. No tool throws. A failure comes back as `blocked` (stop the batch) or
// `error` (move to the next file), and neither uses up one of the file's attempts.
export function createTeam({ config, job, log, publish, merge = mergePullRequest, deadline, onEvent, onCheckpoint }) {
  const store = new FileMemoryStore(join(config.stateDir, "lessons.jsonl"));
  const outcomes = config.dryRun ? "outcomes.dry-run" : "outcomes";
  const handoff = (name) => join(config.stateDir, outcomes, `${slugFor(job.file)}-${job.attempt}-${name}.json`);
  const onRetry = (details) => log("retry", { ...job, ...details });

  // Runs one agent's work and leaves the outcome on disk for the next agent, also after a restart.
  const step = (name, work) => async () => {
    log(`${name}.started`, job);
    let outcome;
    try {
      outcome = await work();
    } catch (error) {
      outcome = { verdict: stopsNight(error) ? "blocked" : "error", reason: error.message };
    }
    writeJson(handoff(name), outcome);
    log(`${name}.finished`, { ...job, ...outcome });
    return outcome;
  };
  const previous = (name, who) => readJson(handoff(name)) ?? { verdict: "blocked", reason: `The ${who} did not finish` };

  const fix = step("fix", async () => {
    if (config.dryRun) return { changed: false, planned: true };
    await syncBase(config);
    const lessons = (await lessonsFor(store, job.file)).map((record) => record.content);
    return fixFile(config, { ...job, onRetry }, lessons);
  });

  // Unit tests and type check, a second Tirion that only reads, then the PR and its SonarQube gate.
  const checkChange = async (fixed) => {
    let result = fixed.changed ? await testFile(config, job) : { verdict: "fail", reason: fixed.reason };
    if (result.verdict !== "pass") return result;
    const { sha } = result;
    if (config.codeReview) {
      const review = await reviewChange(config, { ...job, onRetry });
      log("review.code", { ...job, ...review });
      if (review.verdict !== "pass") return review;
    }
    return publish(config, { ...job, sha, onRetry, deadline });
  };

  const review = step("review", async () => {
    if (config.dryRun) return { verdict: "planned" };
    const fixed = previous("fix", "Fixer");
    if (failed(fixed)) return fixed;
    const result = await checkChange(fixed);
    if (result.verdict === "fail") await remember(store, job, result.reason);
    return result;
  });

  const mergeStep = step("merge", async () => {
    const reviewed = previous("review", "Reviewer");
    if (reviewed.verdict !== "pass" || reviewed.merged || !config.autoMerge) return reviewed;
    const merged = await merge(config, { number: reviewed.number, sha: reviewed.sha, onRetry });
    if (merged.merged) await syncBase(config);
    return { ...reviewed, ...merged };
  });

  const record = async () => {
    const outcome = previous("merge", "Merger");
    try {
      const pushed = await publishLogs(config, `Added run log for ${job.file}`);
      log("scribe.finished", { ...job, ...pushed });
    } catch (error) {
      // The logs stay on disk and go out with the next push. The shift does not stop for them.
      log("scribe.failed", { ...job, reason: error.message });
    }
    return outcome;
  };

  return buildWorkflow({
    id: "luxon-migration",
    name: "Luxon migration",
    onEvent,
    onCheckpoint,
    members: [
      {
        id: "fixer",
        name: "Fixer",
        instructions: "Migrate the file with fix_file, then report the result.",
        toolName: "fix_file",
        description: "Rewrite one file from moment to Luxon with Tirion and commit it.",
        execute: fix,
      },
      {
        id: "reviewer",
        name: "Reviewer",
        instructions: "Check the Fixer's change with review_file, then report the verdict.",
        toolName: "review_file",
        description: "Run tests and type check, review the diff, open the PR and read its quality gate.",
        execute: review,
      },
      {
        id: "merger",
        name: "Merger",
        instructions: "Merge the approved pull request with merge_pr, then report the result.",
        toolName: "merge_pr",
        description: "Squash-merge the exact commit the Reviewer passed.",
        execute: mergeStep,
      },
      {
        id: "scribe",
        name: "Scribe",
        instructions: "Publish the run log with publish_log, then report the file's result.",
        toolName: "publish_log",
        description: "Commit and push the run logs.",
        execute: record,
      },
    ],
  });
}

// The end of a shift: send the morning report, then publish it with the logs.
export function createReportTeam({ config, shiftId, message, log, send = sendDiscord }) {
  const report = async () => {
    try {
      const sent = await send(config, message, { onRetry: (details) => log("retry", details) });
      log("reporter.finished", sent);
      return sent;
    } catch (error) {
      log("reporter.failed", { reason: error.message });
      return { sent: false, reason: error.message };
    }
  };
  let delivery;
  const publish = async () => {
    try {
      log("scribe.finished", await publishLogs(config, `Added morning report for shift ${shiftId}`));
    } catch (error) {
      log("scribe.failed", { reason: error.message });
    }
    return delivery;
  };

  return buildWorkflow({
    id: "morning-report",
    name: "Morning report",
    members: [
      {
        id: "reporter",
        name: "Reporter",
        instructions: "Send the morning report with send_report.",
        toolName: "send_report",
        description: "Send the morning report to Discord.",
        execute: async () => {
          delivery = await report();
          return delivery;
        },
      },
      {
        id: "scribe",
        name: "Scribe",
        instructions: "Publish the report and logs with publish_log.",
        toolName: "publish_log",
        description: "Commit and push the run logs.",
        execute: publish,
      },
    ],
  });
}
