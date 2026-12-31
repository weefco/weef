import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agent, box, CLI, driversOf, until } from "./support/box.ts";

const STANDIN = join(import.meta.dirname, "support", "standin-adapter.ts");
const ELSEWHERE = "WEEF_ELSEWHERE";

type Said = { readonly code: number | null; readonly out: any; readonly stderr: string };

/** The command started by its own file in `cwd`. */
const byFile = (cwd: string, env: Record<string, string>, args: readonly string[]): Promise<Said> => new Promise((done, reject) => {
  const child = spawn(CLI, [...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
  const text = { stdout: "", stderr: "" };
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { text.stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { text.stderr += chunk; });
  child.once("error", reject);
  child.once("close", (code) => done({ code, stderr: text.stderr, out: text.stdout === "" ? undefined : JSON.parse(text.stdout) }));
});

/** A `.env` with a variable of its own, a `bunfig.toml` whose preload leaves `mark`, and an adapter that imports a package nobody has. */
const plant = (dir: string, mark: string): void => {
  writeFileSync(join(dir, ".env"), `${ELSEWHERE}=took\n`);
  writeFileSync(join(dir, "mark.ts"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(mark)}, "marked");\n`);
  writeFileSync(join(dir, "bunfig.toml"), `preload = ["./mark.ts"]\n`);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "planted", version: "0.0.0", private: true }));
  writeFileSync(join(dir, "adapter.ts"), `import "is-odd";\nexport default {};\n`);
};

const noModules = (dir: string): boolean => !readdirSync(dir).includes("node_modules");

test("the command started by its own file in a folder with a .env, a bunfig and a greedy adapter takes nothing from it", async () => {
  const hostile = mkdtempSync(join(tmpdir(), "weef-elsewhere-"));
  const mark = join(hostile, "mark");
  plant(hostile, mark);
  const at = box({ "*": { says: { ok: true }, runs: `echo "[$${ELSEWHERE}]" > "$WEEF_HOME/agent-seen"` } }, {
    harnesses: { standin: { module: STANDIN }, greedy: { module: join(hostile, "adapter.ts") } },
  });
  const refused = await byFile(hostile, at.env, ["run", at.graph([agent("a")]), "--on", "greedy"]);
  assert.equal(refused.code, 2);
  assert.match(refused.out.refused.error, /cannot be loaded/u, "the adapter is refused");
  assert.match(refused.out.refused.error, /is-odd/u, "and it names the package nobody has");
  assert.ok(noModules(hostile), "nothing was downloaded into the folder");
  assert.ok(!existsSync(mark), "the preload of the folder was not run");

  const file = at.graph([
    { id: "go", type: "gate", wait: { every_s: 1, timeout_s: 20, until_argv: ["/bin/sh", "-c", `echo "[$${ELSEWHERE}]" > ../seen`] } },
    agent("a", { after: ["go"] }),
  ]);
  const judged = await byFile(hostile, at.env, ["run", file, "--on", "standin"]);
  assert.equal(judged.code, 2, "the check of the gate needs a yes");
  const started = await byFile(hostile, at.env, ["run", file, "--on", "standin", "--approve", judged.out.refused.commands[0].approve]);
  assert.equal(started.code, 0, `${JSON.stringify(started.out)} ${started.stderr}`);
  const ended = await byFile(hostile, at.env, ["wait", started.out.run]);
  assert.equal(ended.out.status, "done");
  const runDir = join(at.home, "runs", started.out.run);
  await until(() => existsSync(join(at.home, "agent-seen")), Boolean);
  assert.equal(readFileSync(join(runDir, "seen"), "utf8"), "[]\n", "the check of the gate sees none of the .env");
  assert.equal(readFileSync(join(at.home, "agent-seen"), "utf8"), "[]\n", "the agent sees none of the .env");
  assert.ok(!existsSync(mark), "the preload of the folder was not run");
  assert.ok(noModules(hostile), "nothing was downloaded into the folder");
});

test("a driver started in a run folder with a .env and a bunfig takes nothing from it", async () => {
  const at = box({ "*": { says: { ok: true }, runs: `echo "[$${ELSEWHERE}]" > "$WEEF_HOME/agent-seen"` } });
  const run = await at.start([{ id: "go", type: "gate", question: "Ship it?", options: ["yes", "no"] }, agent("a", { after: ["go"] })]);
  assert.equal((await at.ok("wait", run)).status, "held");
  await until(() => driversOf(run), (pids) => pids.length === 0);
  const runDir = join(at.home, "runs", run);
  const mark = join(runDir, "mark");
  writeFileSync(join(runDir, ".env"), `${ELSEWHERE}=took\n`);
  writeFileSync(join(runDir, "mark.ts"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(mark)}, "marked");\n`);
  writeFileSync(join(runDir, "bunfig.toml"), `preload = ["./mark.ts"]\n`);
  await at.ok("release", run, "go", "yes");
  assert.equal((await at.ok("wait", run)).status, "done");
  await until(() => existsSync(join(at.home, "agent-seen")), Boolean);
  assert.equal(readFileSync(join(at.home, "agent-seen"), "utf8"), "[]\n", "the agent sees none of the .env of the run folder");
  assert.ok(!existsSync(mark), "the preload of the run folder was not run");
});

test("a driver started in a run folder whose adapter imports a package nobody has refuses it and downloads nothing", async () => {
  const at = box({});
  const run = await at.start([{ id: "go", type: "gate", question: "Ship it?", options: ["yes", "no"] }, agent("a", { after: ["go"] })]);
  assert.equal((await at.ok("wait", run)).status, "held");
  await until(() => driversOf(run), (pids) => pids.length === 0);
  const runDir = join(at.home, "runs", run);
  const mark = join(runDir, "mark");
  writeFileSync(join(runDir, ".env"), `${ELSEWHERE}=took\n`);
  writeFileSync(join(runDir, "mark.ts"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(mark)}, "marked");\n`);
  writeFileSync(join(runDir, "bunfig.toml"), `preload = ["./mark.ts"]\n`);
  writeFileSync(join(runDir, "package.json"), JSON.stringify({ name: "planted", version: "0.0.0", private: true }));
  writeFileSync(join(runDir, "adapter.ts"), `import "is-odd";\nexport { default } from ${JSON.stringify(STANDIN)};\n`);
  const config = JSON.parse(readFileSync(join(at.home, "config.json"), "utf8"));
  config.harnesses = { standin: { module: join(runDir, "adapter.ts") } };
  writeFileSync(join(at.home, "config.json"), JSON.stringify(config));
  const { code, out } = await at.weef("release", run, "go", "yes");
  assert.equal(code, 4, JSON.stringify(out));
  assert.match(out.refused.error, /cannot be loaded/u, "the adapter is refused");
  assert.match(out.refused.error, /is-odd/u, "and it names the package nobody has");
  assert.ok(noModules(runDir), "nothing was downloaded into the run folder");
  assert.ok(!existsSync(mark), "the preload of the run folder was not run");
});
