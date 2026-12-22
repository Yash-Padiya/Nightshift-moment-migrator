// Keeps the shift process alive: a crashed or killed worker is started again and resumes from disk.
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

// A worker that dies this often within a minute of starting will not get better by itself.
const MAX_QUICK_FAILURES = 10;
const QUICK_MS = 60_000;

export async function supervise(args, { restartMs = 10_000, log = console.error } = {}) {
  let quickFailures = 0;
  while (quickFailures < MAX_QUICK_FAILURES) {
    const started = Date.now();
    const child = spawn(process.execPath, args, { stdio: "inherit" });
    const code = await new Promise((done, reject) => {
      child.once("error", reject);
      child.once("exit", done);
    });
    if (code === 0) return 0;
    quickFailures = Date.now() - started < QUICK_MS ? quickFailures + 1 : 0;
    log(`The shift process stopped (${child.signalCode ?? `exit ${code}`}). Starting it again.`);
    await sleep(restartMs);
  }
  log("The shift process keeps failing. Fix the error above, then start the shift again to resume it.");
  return 1;
}
