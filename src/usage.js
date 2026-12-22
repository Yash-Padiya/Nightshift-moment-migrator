// What each Tirion run used, kept on disk so the morning report can add up a whole shift.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

const LISTED_RUNS = 20;
const ROLES = { fixer: "Fixer", review: "Reviewer's code review" };

const usagePath = (config) => join(config.stateDir, "usage.jsonl");

// `tirion --format result-json` prints one object. Anything else is taken as the plain answer.
export function parseResult(stdout) {
  try {
    const report = JSON.parse(stdout);
    if (report?.schema_version) return { answer: report.final_text ?? "", report };
  } catch {
    // Not JSON: the run was stopped before it could report.
  }
  return { answer: stdout };
}

function tokensOf(report) {
  const usage = report?.usage?.session ?? report?.usage?.turn;
  if (!usage || typeof usage.input_tokens !== "number") return undefined;
  return {
    input: usage.input_tokens,
    output: usage.output_tokens ?? 0,
    reasoning: usage.reasoning_output_tokens ?? 0,
    cacheRead: usage.cached_input_tokens ?? 0,
    cacheWrite: usage.cache_write_input_tokens ?? 0,
    usd: (usage.estimated_usd_micros ?? 0) / 1e6,
    coveredUsd: (usage.subscription_covered_usd_micros ?? 0) / 1e6,
  };
}

export function recordUsage(config, { role, file, attempt, ms, exitCode }, report) {
  const entry = {
    time: new Date().toISOString(),
    role,
    file,
    attempt,
    ms,
    exitCode,
    model: report?.effective_model,
    steps: report?.model_steps,
    toolCalls: report?.tools?.calls,
    tokens: tokensOf(report),
  };
  mkdirSync(config.stateDir, { recursive: true });
  appendFileSync(usagePath(config), `${JSON.stringify(entry)}\n`);
}

// Runs since `since`, an ISO time.
export function usageSince(config, since) {
  const path = usagePath(config);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.time >= since);
}

const number = (value) => value.toLocaleString("en-US");
const dollars = (value) => `$${value.toFixed(4)}`;
const runs = (entries) => `${entries.length} run${entries.length === 1 ? "" : "s"}`;

function total(entries) {
  const sum = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, usd: 0, coveredUsd: 0 };
  for (const { tokens } of entries) {
    for (const key of Object.keys(sum)) sum[key] += tokens?.[key] ?? 0;
  }
  return sum;
}

function runLine(entry) {
  const { tokens } = entry;
  const parts = [
    entry.model,
    `${Math.round(entry.ms / 1000)} s`,
    entry.steps === undefined ? undefined : `${entry.steps} model steps`,
    entry.toolCalls === undefined ? undefined : `${entry.toolCalls} tool calls`,
    tokens ? `${number(tokens.input)} in, ${number(tokens.output)} out, ${dollars(tokens.usd)}` : "tokens not reported",
    entry.exitCode === 0 ? undefined : `exit ${entry.exitCode}`,
  ].filter(Boolean);
  return `   • ${ROLES[entry.role] ?? entry.role}, ${basename(entry.file)}, attempt ${entry.attempt}: ${parts.join(", ")}`;
}

// The report's token section. Only Tirion calls a language model; the Omega agents follow fixed rules.
export function usageLines(entries) {
  const noModel = "• Merger, Reporter, Scribe: no language model, 0 tokens";
  if (entries.length === 0) return ["**Tokens and cost**", "• No Tirion run this shift, so no tokens were used", noModel];
  const all = total(entries);
  const unreported = entries.filter((entry) => !entry.tokens).length;
  const byRole = Object.entries(ROLES).flatMap(([role, name]) => {
    const own = entries.filter((entry) => entry.role === role);
    if (own.length === 0) return [];
    const sum = total(own);
    return [`• ${name}: ${runs(own)}, ${number(sum.input)} in, ${number(sum.output)} out, ${dollars(sum.usd)}`];
  });
  const lines = [
    "**Tokens and cost**",
    `• Total: ${runs(entries)} of Tirion, ${number(all.input + all.output)} tokens (${number(all.input)} in, ${number(all.output)} out)`,
    `• Of the input: ${number(all.cacheRead)} read from cache, ${number(all.cacheWrite)} written to cache`,
    `• Of the output: ${number(all.reasoning)} reasoning tokens`,
    `• Estimated cost: ${dollars(all.usd)} at list prices, ${dollars(all.coveredUsd)} of it covered by your subscription`,
    ...byRole,
    noModel,
  ];
  if (unreported > 0) lines.push(`• Not counted: ${unreported} of the runs stopped before reporting tokens`);
  lines.push("**Each Tirion run**", ...entries.slice(0, LISTED_RUNS).map(runLine));
  if (entries.length > LISTED_RUNS) lines.push(`   • and ${entries.length - LISTED_RUNS} more, in usage.jsonl in the state folder`);
  return lines;
}
