// A program of a harness that keeps a session only from the first reply in it on: `forgetful.mjs <plan.json> <arguments>...`; its first
// process dies with its group at the first line of a recording, a later one plays all of it, and one to go on with a session is
// turned down.
import { appendFileSync, existsSync, readFileSync, writeSync } from "node:fs";

const [plan, ...argv] = process.argv.slice(2);
const { recording, resumes, refusal } = JSON.parse(readFileSync(plan, "utf8"));
const isFirst = !existsSync(`${plan}.log`);
appendFileSync(`${plan}.log`, `${JSON.stringify(argv)}\n`);
const text = readFileSync(recording, "utf8");
if (isFirst) {
  writeSync(1, text.slice(0, text.indexOf("\n") + 1));
  process.kill(0, "SIGKILL");
} else if (argv.includes(resumes)) {
  writeSync(refusal.stdout === undefined ? 2 : 1, `${refusal.stdout ?? refusal.stderr}\n`);
  process.exitCode = 1;
} else writeSync(1, text);
