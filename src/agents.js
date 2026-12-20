// The two Omega agents and the workflow that connects them.
//
// Each agent's "model" is a fixed policy: call its one tool, then report the result. The language
// model work happens inside the Fixer's tool, which runs Tirion.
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
import { readJson, slugFor, writeJson } from "./files.js";
import { fixFile, testFile } from "./ghost.js";
import { stopsNight } from "./retry.js";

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

// `job` is {file, attempt}. Neither tool throws. A failure comes back as `blocked` (stop the night) or
// `error` (move to the next file), and neither uses up one of the file's attempts.
export function createTeam({ config, job, log, publish, onEvent, onCheckpoint }) {
  const store = new FileMemoryStore(join(config.stateDir, "lessons.jsonl"));
  const fixOutcomeFile = join(config.stateDir, "outcomes", `${slugFor(job.file)}-${job.attempt}.json`);

  const onRetry = (details) => log("retry", { ...job, ...details });
  const failed = (outcome) => outcome?.verdict === "blocked" || outcome?.verdict === "error";

  const guarded = (name, work) => async () => {
    log(`${name}.started`, job);
    let outcome;
    try {
      outcome = await work();
    } catch (error) {
      outcome = { verdict: stopsNight(error) ? "blocked" : "error", reason: error.message };
    }
    log(`${name}.finished`, { ...job, ...outcome });
    return outcome;
  };

  const fix = guarded("fix", async () => {
    if (config.dryRun) return { changed: false, planned: true };
    const lessons = (await lessonsFor(store, job.file)).map((record) => record.content);
    return fixFile(config, { ...job, onRetry }, lessons);
  });

  const fixTool = tool({
    name: "fix_file",
    description: "Rewrite one file from moment to Luxon with Tirion and commit it.",
    inputSchema: {},
    // Failures are saved too, so the Checker passes them on instead of reading an older outcome.
    execute: async () => {
      const outcome = await fix();
      if (!config.dryRun) writeJson(fixOutcomeFile, outcome);
      return outcome;
    },
  });

  const checkTool = tool({
    name: "check_file",
    description: "Run the file's unit tests, open the PR and read the quality gate.",
    inputSchema: {},
    execute: guarded("check", async () => {
      if (config.dryRun) return { verdict: "planned" };
      const fix = readJson(fixOutcomeFile);
      if (fix === undefined) return { verdict: "blocked", reason: "The Fixer did not finish" };
      if (failed(fix)) return fix;
      let result = fix.changed ? await testFile(config, job) : { verdict: "fail", reason: fix.reason };
      if (result.verdict === "pass") result = await publish(config, { ...job, sha: result.sha, onRetry });
      if (result.verdict === "fail") await remember(store, job, result.reason);
      return result;
    }),
  });

  const fixerModel = policy("fixer-policy", "fix_file");
  const checkerModel = policy("checker-policy", "check_file");
  const fixer = agent({
    id: "fixer",
    name: "Fixer",
    instructions: "Migrate the file with fix_file, then report the result.",
    model: fixerModel.id,
    tools: ["fix_file"],
  });
  const checker = agent({
    id: "checker",
    name: "Checker",
    instructions: "Check the Fixer's change with check_file, then report the verdict.",
    model: checkerModel.id,
    tools: ["check_file"],
  });

  const workflow = defineWorkflow({
    id: "luxon-migration",
    name: "Luxon migration",
    steps: [inputStep("input"), agentStep("fix", fixer), agentStep("check", checker), outputStep("final")],
  });
  const tools = new ToolRegistry();
  tools.register(fixTool);
  tools.register(checkTool);
  const providers = new ProviderRegistry().register(fixerModel).register(checkerModel);
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools, providers }),
    agents: [fixer.spec, checker.spec],
    onEvent,
    onCheckpoint,
  });
  return { workflow: workflow.workflow, runner };
}
