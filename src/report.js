import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { readJson } from "./files.js";
import { scout } from "./ghost.js";
import { usageLines, usageSince } from "./usage.js";

const LISTED = 10;

export function formatReport(files, progress, dryRun = false) {
  const rows = files.map((file) => {
    const entry = progress.files[file];
    if (!entry) return `- ${file}: not started`;
    const merged = entry.merged ? "merged" : undefined;
    const details = [entry.pr, merged, entry.reason?.split("\n")[0]].filter(Boolean).join(" — ");
    const suffix = details ? ` — ${details}` : "";
    return `- ${file}: ${entry.status} after ${entry.attempts} attempt(s)${suffix}`;
  });
  const title = dryRun ? "# Morning report (dry run: nothing was changed)" : "# Morning report";
  return `${title}\n\n${rows.join("\n") || "No files to migrate."}\n`;
}

export function writeReport(config, log, files, progress) {
  const path = join(config.runsDir, `report-${log.runId}.md`);
  writeFileSync(path, log.redact(formatReport(files, progress, config.dryRun)));
  return path;
}

const clock = (iso) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
const count = (number, noun) => `${number} ${noun}${number === 1 ? "" : "s"}`;

function needsYou(entries) {
  const waiting = entries.filter(([, entry]) => entry.status === "needs-human" || (entry.status === "done" && !entry.merged));
  if (waiting.length === 0) return ["✅ Needs you: nothing"];
  const lines = waiting.slice(0, LISTED).map(([file, entry]) => `   • ${entry.pr ?? file}: ${entry.reason?.split("\n")[0] ?? "review and merge"}`);
  if (waiting.length > LISTED) lines.push(`   • and ${waiting.length - LISTED} more, see the report in runs/`);
  return [`🟡 Needs you: ${count(waiting.length, "item")}`, ...lines];
}

function sonarLine(entries) {
  const passed = entries.filter(([, entry]) => entry.gate === "passed").length;
  const failures = entries.reduce((total, [, entry]) => total + (entry.gateFailures ?? 0), 0);
  if (passed + failures === 0) return "⚪ SonarQube quality gate: no pull request reached it";
  const mark = failures === 0 ? "🟢" : "🟠";
  return `${mark} SonarQube quality gate: passed on ${count(passed, "pull request")}, failed ${count(failures, "time")}`;
}

// Who did what this shift, so the report shows each agent's part.
function agentLines(entries, config, usage) {
  const fixerRuns = usage.filter((entry) => entry.role === "fixer").length;
  const attempts = entries.reduce((total, [, entry]) => total + (entry.attempts ?? 0), 0);
  const gated = entries.filter(([, entry]) => entry.gate).length;
  const passed = entries.filter(([, entry]) => entry.gate === "passed").length;
  const failed = entries.reduce((total, [, entry]) => total + (entry.gateFailures ?? 0), 0);
  const merged = entries.filter(([, entry]) => entry.merged).length;
  return [
    "**Agents this shift**",
    `• Fixer (Tirion, headless): ${count(fixerRuns, "run")}, ${count(attempts, "counted attempt")} on ${count(entries.length, "file")}`,
    `• Reviewer (unit tests and SonarQube gate): ${count(gated, "PR")} read, ${passed} passed, ${failed} failed`,
    `• Merger (squash-merge of the tested commit): ${count(merged, "PR")} merged${config.autoMerge ? "" : ", AUTO_MERGE is off"}`,
    config.dryRun
      ? "• Reporter: this message. Dry run, so nothing was pushed."
      : "• Reporter: this message. Scribe: commits runs/ after it is sent, when PUSH_LOGS=true",
  ];
}

// One line per file touched this shift: status, attempts, gate, PR and the first line of any reason.
function fileLines(entries) {
  if (entries.length === 0) return [];
  const lines = entries.slice(0, LISTED).map(([file, entry]) => {
    const parts = [
      entry.status,
      count(entry.attempts ?? 0, "attempt"),
      entry.gate ? `gate ${entry.gate}` : undefined,
      entry.merged ? "merged" : undefined,
      entry.pr,
      entry.reason?.split("\n")[0]?.slice(0, 120),
    ].filter(Boolean);
    return `   • ${file}: ${parts.join(", ")}`;
  });
  if (entries.length > LISTED) lines.push(`   • and ${entries.length - LISTED} more, see runs/`);
  return ["**Files this shift**", ...lines, ""];
}

// Time since the shift started, less the time the process was stopped.
export function workedMs(shift, now) {
  const down = shift.interruptions.reduce((sum, gap) => sum + (Date.parse(gap.resumedAt) - Date.parse(gap.stoppedAt)), 0);
  return Math.max(0, now.getTime() - Date.parse(shift.startedAt) - down);
}

// What happened during this shift only: files updated since it started.
async function shiftFacts(config, shift, now) {
  const progress = readJson(join(config.stateDir, config.dryRun ? "progress.dry-run.json" : "progress.json"));
  const all = Object.entries(progress?.files ?? {});
  const entries = all.filter(([, entry]) => entry.updatedAt >= shift.startedAt);
  return {
    entries,
    merged: entries.filter(([, entry]) => entry.merged),
    migrated: entries.filter(([, entry]) => entry.status === "done").length,
    deferred: entries.filter(([, entry]) => entry.status === "deferred").length,
    open: (await scout(config)).filter((file) => progress?.files[file]?.status !== "done").length,
    hours: (workedMs(shift, now) / 3_600_000).toFixed(1),
    usage: usageSince(config, shift.startedAt),
  };
}

// Discord turns a bare link into a large preview card; <link> keeps the message short.
const prLink = (entry) => {
  const number = entry.pr?.split("/").at(-1);
  return number ? `[#${number}](<${entry.pr}>)` : undefined;
};
const shortName = (file) => file.split("/").at(-1);
const compact = (value) => (value >= 1e6 ? `${(value / 1e6).toFixed(1)}M` : value >= 1e3 ? `${Math.round(value / 1e3)}k` : String(value));

// The morning message: short enough to read before coffee. The details go to runs/shift-<time>.md.
export async function morningReport(config, shift, now) {
  const { entries, merged, migrated, deferred, open, hours, usage } = await shiftFacts(config, shift, now);
  const waiting = entries.filter(([, entry]) => entry.status === "needs-human" || (entry.status === "done" && !entry.merged));
  const passed = entries.filter(([, entry]) => entry.gate === "passed").length;
  const failures = entries.reduce((total, [, entry]) => total + (entry.gateFailures ?? 0), 0);
  const tokens = usage.reduce((total, { tokens: used }) => total + (used ? used.input + used.output : 0), 0);
  const usd = usage.reduce((total, { tokens: used }) => total + (used?.usd ?? 0), 0);

  const headline = config.dryRun
    ? `🧪 **Night Shift, dry run.** ${count(entries.length, "file")} planned, nothing touched.`
    : migrated > 0
      ? `☀️ **Good morning!** While you slept, the agents moved ${count(migrated, "file")} off moment. 🕰️➡️✨`
      : "☀️ **Good morning!** A quiet night: no file was migrated.";
  const lines = [headline, ""];
  if (merged.length > 0) {
    const shown = merged.slice(0, 5).map(([file, entry]) => `${prLink(entry) ?? ""} ${shortName(file)}`.trim());
    const more = merged.length > 5 ? `, +${merged.length - 5} more` : "";
    lines.push(`✅ Merged: ${shown.join(", ")}${more}`);
  }
  if (passed + failures > 0) lines.push(`🛡️ SonarQube: ${passed} passed, ${failures} failed`);
  if (deferred > 0) lines.push(`⏸️ ${count(deferred, "file")} set aside, retried next shift`);
  for (const { stoppedAt, resumedAt } of shift.interruptions) {
    lines.push(`🔌 Stopped at ${clock(stoppedAt)}, back at ${clock(resumedAt)} from the saved step`);
  }
  if (shift.lastBlocked) lines.push(`🚧 Waited on: ${shift.lastBlocked.split("\n")[0].slice(0, 120)}`);
  if (shift.idleSince) lines.push(`💤 Nothing left to migrate from ${clock(shift.idleSince)}; kept watching until the shift ended`);
  const fixerRuns = usage.filter((run) => run.role === "fixer").length;
  const reviewRuns = usage.filter((run) => run.role === "review").length;
  const gated = entries.filter(([, entry]) => entry.gate).length;
  lines.push("", "**Agents**");
  lines.push(`🔧 Fixer: ${count(fixerRuns, "run")}`);
  lines.push(`🔍 Reviewer: ${count(reviewRuns, "run")}, ${count(gated, "PR")} gated, ${passed} passed, ${failures} failed`);
  lines.push(`🔀 Merger: ${count(merged.length, "PR")} merged`);
  lines.push(`🤖 ${count(usage.length, "Tirion run")} · ${compact(tokens)} tokens · $${usd.toFixed(2)} · ${hours} h`);
  lines.push(`📉 ${count(open, "file")} still on moment`);
  if (waiting.length === 0) {
    lines.push("", "🙌 Needs you: nothing. Enjoy the coffee.");
  } else {
    lines.push("", `🙋 Needs you (${waiting.length}):`);
    for (const [file, entry] of waiting.slice(0, 5)) {
      const why = entry.status === "done" ? "green, waiting for your merge" : (entry.reason?.split("\n")[0] ?? "").slice(0, 80);
      lines.push(`• ${[prLink(entry), shortName(file)].filter(Boolean).join(" ")}: ${why}`);
    }
    if (waiting.length > 5) lines.push(`• +${waiting.length - 5} more in runs/`);
  }
  return lines.join("\n");
}

// Everything, for runs/shift-<time>.md: each agent's part, each file and each Tirion run.
export async function shiftDetails(config, shift, now) {
  const { entries, merged, migrated, deferred, open, hours, usage } = await shiftFacts(config, shift, now);
  const lines = [
    "## Details",
    "",
    `• ${count(migrated, "file")} migrated from moment, ${merged.length} merged`,
  ];
  if (config.dryRun) lines.push(`• ${count(entries.length, "file")} planned`);
  if (deferred > 0) lines.push(`• ${count(deferred, "file")} set aside after an error`);
  lines.push(`• ${count(open, "file")} in scope still to migrate`);
  for (const { stoppedAt, resumedAt } of shift.interruptions) {
    lines.push(`• ${clock(stoppedAt)}: the process stopped. ${clock(resumedAt)}: picked up again from the saved step`);
  }
  if (shift.lastBlocked) lines.push(`• Waited on a blocker: ${shift.lastBlocked.split("\n")[0].slice(0, 200)}`);
  if (shift.idleSince) lines.push(`• Nothing left to migrate from ${clock(shift.idleSince)}; the shift kept checking until its time was up`);
  lines.push(`• Worked ${hours} h; stopped because ${shift.ended}`, "", sonarLine(entries), ...agentLines(entries, config, usage), "", ...fileLines(entries), ...usageLines(usage), "", ...needsYou(entries));
  return lines.join("\n");
}
