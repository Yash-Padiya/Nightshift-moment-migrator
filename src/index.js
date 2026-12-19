import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { readJson } from "./files.js";
import { progressPath, runNight } from "./night.js";
import { formatReport } from "./report.js";
import { tick } from "./schedule.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const envFile = join(root, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const config = loadConfig(process.env, root);

function summarize(result) {
  console.log(formatReport(result.files, result.progress, config.dryRun));
  console.log(`Log: ${result.log}`);
  if (result.blocked) process.exitCode = 2;
}

const command = process.argv[2] ?? "run";
if (command === "run") {
  summarize(await runNight(config));
} else if (command === "tick") {
  const outcome = await tick(config, runNight);
  if (outcome.ran) summarize(outcome.result);
  else console.log(`Not due. Last run: ${outcome.lastRunAt}`);
} else if (command === "report") {
  const progress = readJson(progressPath(config)) ?? { files: {} };
  console.log(formatReport(Object.keys(progress.files), progress, config.dryRun));
} else {
  console.error("usage: node src/index.js run|tick|report");
  process.exitCode = 1;
}
