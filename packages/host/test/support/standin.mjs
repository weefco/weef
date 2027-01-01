// A harness that plays a script: `standin.mjs <key of the agent> [<session>]`, with WEEF_STANDIN naming a script whose parts
// are the `Seat` of core's adapter kit; it prints one JSON object on each line.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";

const [key, earlier] = process.argv.slice(2);
const file = process.env.WEEF_STANDIN;
const seats = JSON.parse(readFileSync(file, "utf8"));
const seat = seats[key] ?? seats["*"];
const session = earlier ?? randomUUID();
const prompt = readFileSync(0, "utf8");
appendFileSync(`${file}.log`, `${JSON.stringify({ key, session, resumed: earlier !== undefined, pid: process.pid, prompt, run: process.env.WEEF_RUN, cwd: process.cwd(), hidden: process.env.STANDIN_SESSION })}\n`);
const say = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);

// One that is asked again may hang before it has opened its session.
if (seat.hangsAgain && earlier !== undefined) await new Promise((next) => setTimeout(next, 60_000));
say({ type: "session", id: session });
for (const [path, text] of Object.entries(seat.writes ?? {})) {
  // The run dir is two levels above the work dir.
  const at = resolve("../..", path);
  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(at, text);
}
if (seat.refused !== undefined) {
  say({ type: "end", error: seat.refused, untilMs: seat.untilMs });
  process.exit(1);
}
// A command that it runs has a process group of its own, and prints to this process.
if (seat.runs !== undefined) spawn("/bin/sh", ["-c", seat.runs], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
// A command that it leaves in the background of its session is no child of it, and `left-adapter.ts` ends it by its line here.
const leave = () => {
  const start = 'const left = require("node:child_process").spawn("sleep", ["300"], { detached: true, stdio: "ignore" }); left.unref(); console.log(left.pid);';
  const pid = Number(spawnSync(process.execPath, ["-e", start], { encoding: "utf8" }).stdout);
  appendFileSync(join(dirname(file), "background.jsonl"), `${JSON.stringify({ run: process.env.WEEF_RUN, key, session, pid, sinceMs: Date.now() })}\n`);
};
let leaves = seat.leaves ?? 0;
if (leaves-- > 0) leave();
// So many MB of lines that its adapter skips.
const noise = `${JSON.stringify({ type: "noise", text: "x".repeat(1000) })}\n`.repeat(1000);
for (let nth = 0; nth < (seat.chattersMb ?? 0); nth += 1) writeSync(1, noise);
for (let nth = 0; nth < (seat.calls ?? 0); nth += 1) {
  say({ type: "reply", call: true, tokens: 1 });
  say({ type: "result", text: `call ${nth}` });
  await new Promise((next) => setTimeout(next, seat.paceMs ?? 0));
}
// One that waits is let go by a file beside the script.
while (seat.waitsFor !== undefined && !existsSync(join(dirname(file), `${seat.waitsFor}.go`))) {
  if (leaves-- > 0) leave();
  await new Promise((next) => setTimeout(next, 10));
}
if (seat.exit !== undefined) process.exit(seat.exit);
const later = earlier !== undefined;
say({ type: "reply", text: later && seat.answersOnce ? "That is all." : `\`\`\`json\n${JSON.stringify(seat.says)}\n\`\`\`\n`, tokens: later ? 0 : seat.spends ?? 0 });
if (seat.holds) setInterval(() => {}, 1000);
else say({ type: "end" });
