// The adapter that the README of this package shows, run as a person runs it: a process, a folder and an agent command.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const EXAMPLE = join(import.meta.dirname, "..", "examples", "command-adapter.ts");

/** An agent that keeps what it was asked in `<step>.<n>`, and answers `{"n": <n>}` once `<step>.go` is there. */
const AGENT = `const fs = require("node:fs"), path = require("node:path");
const dir = process.argv[1], step = path.basename(process.cwd()), asked = fs.readFileSync(0, "utf8");
const n = fs.readdirSync(dir).filter((name) => name.startsWith(step + ".") && /\\d$/.test(name)).length + 1;
fs.writeFileSync(path.join(dir, step + "." + n), asked);
const look = () => fs.existsSync(path.join(dir, step + ".go")) ? console.log(JSON.stringify({ n })) : setTimeout(look, 20);
look();`;

function scene(nodes: readonly object[]) {
  const dir = mkdtempSync(join(tmpdir(), "weef-example-"));
  const graph = join(dir, "graph.json");
  writeFileSync(graph, JSON.stringify({ name: "example", nodes }));
  const start = (...answers: readonly string[]) => {
    const child = spawn(process.execPath, [EXAMPLE, join(dir, "run"), graph, ...answers, "--", process.execPath, "-e", AGENT, dir]);
    const printed = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"] as const) child[name].setEncoding("utf8").on("data", (text: string) => { printed[name] += text; });
    const over = new Promise<number | null>((resolve) => { child.once("close", resolve); });
    return { child, printed, over, trace: async () => { await over; return JSON.parse(printed.stdout) as { verdict: string; nodes: Record<string, { output?: unknown }> }; } };
  };
  return {
    dir, start,
    go: (step: string): void => { writeFileSync(join(dir, `${step}.go`), ""); },
    asked: (step: string, n = 1): string => readFileSync(join(dir, `${step}.${String(n)}`), "utf8"),
    began: (step: string, n = 1): Promise<void> => until(() => existsSync(join(dir, `${step}.${String(n)}`)), `${step} is asked ${String(n)} times`),
  };
}

async function until(isSo: () => boolean, what: string): Promise<void> {
  for (const giveUp = Date.now() + 60_000; !isSo(); await sleep(20)) assert.ok(Date.now() < giveUp, `never: ${what}`);
}

const agent = (id: string, more: object = {}) => ({ id, type: "agent", goal: `do ${id}`, ...more });
const QUESTION = { id: "ok", type: "gate", question: "Go on?", options: ["yes", "no"] };

test("example: a person answers beside a working agent, and the step behind the question starts", { timeout: 120_000 }, async () => {
  const { start, go, began } = scene([agent("slow"), QUESTION, agent("behind", { after: ["ok"] })]);
  const { child, printed, trace } = start();
  await until(() => printed.stderr.includes("ok asks: Go on? [yes | no]"), "the question");
  await began("slow");
  child.stdin.write("ok=maybe\n");
  await until(() => printed.stderr.includes("not taken: "), "the refusal of an answer that is no option");
  child.stdin.write("ok=yes\n");
  await began("behind");
  go("slow");
  go("behind");
  assert.equal((await trace()).verdict, "done");
});

test("example: a run whose driver was killed goes on, and a held one takes its answer on the next start", { timeout: 120_000 }, async () => {
  const { dir, start, go, began } = scene([agent("first"), { ...QUESTION, after: ["first"] }, agent("last", { after: ["ok"] })]);
  const killed = start();
  await began("first");
  killed.child.kill("SIGKILL");
  await killed.over;
  go("first");
  const held = start();
  assert.deepEqual([(await held.trace()).verdict, await held.over], ["held", 0], held.printed.stderr);
  assert.equal(existsSync(join(dir, "last.1")), false, "it went on with no answer");
  go("last");
  assert.equal((await start("ok=yes").trace()).verdict, "done");
});

test("example: an agent that is corrected is told its whole conversation again", { timeout: 120_000 }, async () => {
  const { start, go, asked } = scene([agent("count", { schema: { type: "object", properties: { n: { type: "integer" }, why: { type: "string" } }, required: ["n", "why"] }, retry: { bounded: 0 } })]);
  go("count");
  assert.equal((await start().trace()).verdict, "failed");
  assert.ok(asked("count", 2).startsWith(`[user]\n${asked("count")}\n\n[assistant]\n{"n":1}\n`), asked("count", 2));
});

test("example: a check that is ready before any agent has a folder to run in", { timeout: 120_000 }, async () => {
  const { trace } = scene([{ id: "check", type: "gate", wait: { until_argv: ["true"], every_s: 1, timeout_s: 3 } }]).start();
  assert.equal((await trace()).verdict, "done");
});

test("example: a refused graph says why and leaves nothing", { timeout: 120_000 }, async () => {
  const { dir, start } = scene([{ id: "no-goal", type: "agent" }]);
  const { over, printed } = start();
  assert.equal(await over, 2);
  assert.match(printed.stderr, /no-goal: goal: agent node has no goal/u);
  assert.deepEqual(readdirSync(dir), ["graph.json"]);
});
