import { existsSync, readdirSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { sendDiscord } from "./discord.js";
import { readJson } from "./files.js";
import { progressPath, runNight } from "./night.js";
import { missingTools } from "./process.js";
import { formatReport } from "./report.js";
import { tick } from "./schedule.js";
import { runShift } from "./shift.js";
import { supervise } from "./supervise.js";

const script = fileURLToPath(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));
const envFile = join(root, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

// `--live` is the go-ahead for real work, whatever DRY_RUN says in .env.
if (process.argv.includes("--live")) process.env.DRY_RUN = "false";
// Nothing may stop to ask for a password.
process.env.GIT_TERMINAL_PROMPT = "0";
// -F uses only the user's own ssh config, so a broken system config in /etc/ssh cannot stop git.
process.env.GIT_SSH_COMMAND ??= `ssh -F ${join(process.env.HOME ?? "", ".ssh", "config")} -o BatchMode=yes`;
process.env.NX_DAEMON = "false";
process.env.NX_NO_CLOUD = "true";

const config = loadConfig(process.env, root);
// Ghost pins its own pnpm and needs a newer Node than the terminal's PATH may offer.
if (existsSync(config.toolDir)) process.env.PATH = `${config.toolDir}${delimiter}${process.env.PATH ?? ""}`;

// A live run stops here, before the Fixer spends tokens on a change that could not be tested.
function toolsReady() {
  if (config.dryRun) return true;
  const commands = [config.installCommand, config.buildCommand, config.testCommand, config.typecheckCommand, config.boundariesCommand, config.oxlintCommand, config.formatCommand];
  const missing = missingTools(["git", "gh", config.tirionBin, ...commands.map(([name]) => name)]);
  if (missing.length === 0) return true;
  console.error(`Not started. Not found: ${missing.join(", ")}. Install them, or set GHOST_TOOL_DIR to the folder that holds node and pnpm.`);
  process.exitCode = 1;
  return false;
}

function summarize(result) {
  console.log(formatReport(result.files, result.progress, config.dryRun));
  console.log(`Log: ${result.log}`);
  if (result.blocked) process.exitCode = 2;
}

function latestShiftReport() {
  const names = existsSync(config.runsDir) ? readdirSync(config.runsDir) : [];
  const latest = names.filter((name) => name.startsWith("shift-")).sort((a, b) => a.localeCompare(b)).at(-1);
  return latest && readFileSync(join(config.runsDir, latest), "utf8");
}

const commands = {
  run: async () => {
    if (toolsReady()) summarize(await runNight(config));
  },
  shift: async () => {
    if (!toolsReady()) return;
    process.exitCode = await supervise([script, "shift-worker", ...process.argv.slice(3)]);
  },
  "shift-worker": async () => {
    const result = await runShift(config);
    console.log(result.message);
    console.log(result.delivery.sent ? "Sent to Discord." : `Not sent to Discord: ${result.delivery.reason}`);
  },
  tick: async () => {
    if (!toolsReady()) return;
    const outcome = await tick(config, runNight);
    if (outcome.ran) summarize(outcome.result);
    else console.log(`Not due. Last run: ${outcome.lastRunAt}`);
  },
  report: async () => {
    const progress = readJson(progressPath(config)) ?? { files: {} };
    console.log(formatReport(Object.keys(progress.files), progress, config.dryRun));
  },
  // Sends the last shift's report again, or a test line when there is none yet.
  discord: async () => {
    const delivery = await sendDiscord(config, latestShiftReport() ?? "Night Shift: the Discord webhook works.");
    console.log(delivery.sent ? "Sent to Discord." : `Not sent: ${delivery.reason}`);
    if (!delivery.sent) process.exitCode = 1;
  },
};

const command = process.argv[2] ?? "run";
if (Object.hasOwn(commands, command)) await commands[command]();
else {
  console.error(`usage: node src/index.js ${Object.keys(commands).join("|")} [--live]`);
  process.exitCode = 1;
}
