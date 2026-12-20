import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function formatReport(files, progress, dryRun = false) {
  const rows = files.map((file) => {
    const entry = progress.files[file];
    if (!entry) return `- ${file}: not started`;
    const details = [entry.pr, entry.merged ? "merged" : undefined, entry.reason?.split("\n")[0]].filter(Boolean).join(" — ");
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
