// Selat Probability Desk — sandbox entrypoint for predicted-predictions-week-01.
// The grader runs this file twice with no network and no secrets. Its only job
// is to copy the bind-by-receipt file PREDICTED.json byte for byte into the
// output folder, so the house can verify which fresh predicted.gg agent this
// entry is bound to. The live trading bot lives in node/bot.mjs and runs on
// the entrant's own machine during the race window; nothing here trades.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// In the sandbox the repository is mounted at /bot and results go to /output.
// Locally both fall back to this folder so `node main.ts` works anywhere.
const source = existsSync("/bot/PREDICTED.json")
  ? "/bot/PREDICTED.json"
  : join(here, "PREDICTED.json");
const outDir = existsSync("/output") ? "/output" : here;
const target = join(outDir, "PREDICTED.json");

mkdirSync(outDir, { recursive: true });
copyFileSync(source, target);
// Byte-identical on both grader runs: a plain file copy, no re-serialising,
// no timestamps, nothing derived from the clock or the environment.
console.log(`copied ${source} -> ${target}`);
