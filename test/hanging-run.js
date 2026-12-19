// Child process for the crash test: runs the night and never gets past the publish step.
import { writeFileSync } from "node:fs";
import { loadConfig } from "../src/config.js";
import { runNight } from "../src/night.js";

const [root, marker] = process.argv.slice(2);
await runNight(loadConfig(process.env, root), {
  publish: () => {
    writeFileSync(marker, "");
    return new Promise(() => setInterval(() => {}, 1000));
  },
});
