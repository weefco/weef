import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type { CommandEnd, Probe } from "@weefco/weef-core";
import { allowedAs, allowedIn, unset } from "../src/approval.ts";
import { endLeft, runCommand } from "../src/exec.ts";
import { look } from "../src/processes.ts";

const dirs: string[] = [];
function scratch(): { readonly dir: string; readonly runDir: string } {
  const dir = mkdtempSync(join(tmpdir(), "weef-host-exec-"));
  const runDir = join(dir, "run");
  mkdirSync(runDir, { recursive: true });
  dirs.push(dir);
  return { dir, runDir };
}
process.on("exit", () => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const probeOf = (cwd: string, more: Partial<Probe> = {}, command: Partial<NonNullable<Probe["command"]>> = {}): Probe & Required<Pick<Probe, "command">> => ({
  id: "s#0/exec", gate: "s", argv: ["/bin/sh", "-c", "true"], cwd, timeoutS: 10,
  command: { stdin: "", env: [], keepBytes: 4096, ...command }, ...more,
}) as unknown as Probe & Required<Pick<Probe, "command">>;

const ran = (end: CommandEnd): Extract<CommandEnd, { kind: "ran" }> => {
  assert.equal(end.kind, "ran", JSON.stringify(end));
  return end as Extract<CommandEnd, { kind: "ran" }>;
};
/** Whether a process is at work: one that has ended and waits to be reaped is gone. */
const lives = (pid: number): boolean => {
  const one = look().of(pid);
  return one !== undefined && one.state !== "Z";
};

async function until(met: () => boolean, what: string): Promise<void> {
  for (let tries = 0; !met(); tries += 1) {
    assert.ok(tries < 500, what);
    await sleep(20);
  }
}

test("a command reads its stdin, writes its streams and gets the variables its run gives it", async (t) => {
  const { dir, runDir } = scratch();
  process.env["WEEF_TEST_OWN"] = "own-value";
  t.after(() => { delete process.env["WEEF_TEST_OWN"]; });
  const end = ran(await Effect.runPromise(runCommand(
    { dir, runDir, isAllowed: () => true, vars: { WEEF_RUN_ID: "one" } },
    probeOf(runDir, { argv: ["/bin/sh", "-c", "cat; printf '%s' \"$WEEF_TEST_OWN $WEEF_RUN_ID\""] }, { stdin: "hello stdin\n", env: ["WEEF_TEST_OWN"] }),
  )));
  assert.deepEqual([end.exit, end.timedOut, end.stdout.head, end.stderr.bytes], [0, false, "hello stdin\nown-value one", 0]);
});

test("a variable that is not set, and a command nobody allowed, are refused and nothing runs", async () => {
  const { dir, runDir } = scratch();
  const missing = await Effect.runPromise(runCommand({ dir, runDir, isAllowed: () => true, vars: {} }, probeOf(runDir, { argv: ["/bin/sh", "-c", "touch ran"] }, { env: ["WEEF_TEST_NOT_SET_ANYWHERE"] })));
  assert.ok(missing.kind === "refused" && missing.why.includes("WEEF_TEST_NOT_SET_ANYWHERE") && missing.why.endsWith("Nothing was run"), JSON.stringify(missing));
  const denied = await Effect.runPromise(runCommand({ dir, runDir, isAllowed: () => false, vars: {} }, probeOf(runDir, { argv: ["/bin/sh", "-c", "touch ran"] })));
  assert.ok(denied.kind === "refused" && denied.why.includes("nobody has allowed this command"), JSON.stringify(denied));
  assert.deepEqual([existsSync(join(runDir, "ran")), unset(["WEEF_TEST_NOT_SET_ANYWHERE"]).length], [false, 1]);
});

test("a cwd that a link leads out of the run dir is refused", async () => {
  const { dir, runDir } = scratch();
  const outside = mkdtempSync(join(tmpdir(), "weef-host-outside-"));
  dirs.push(outside);
  symlinkSync(outside, join(runDir, "out"));
  const end = await Effect.runPromise(runCommand({ dir, runDir, isAllowed: () => true, vars: {} }, probeOf(join(runDir, "out"))));
  assert.ok(end.kind === "refused" && end.why.includes("is no folder in the run dir"), JSON.stringify(end));
});

test("a command whose time is up is killed with its group and says so", async () => {
  const { dir, runDir } = scratch();
  const end = ran(await Effect.runPromise(runCommand({ dir, runDir, isAllowed: () => true, vars: {} }, probeOf(runDir, { argv: ["/bin/sh", "-c", "sleep 30 & sleep 30"], timeoutS: 0.3 }))));
  assert.deepEqual([end.exit, end.timedOut], [-9, true]);
});

test("an interrupt kills the group of a command and returns only once it is gone", async () => {
  const { dir, runDir } = scratch();
  const family = join(runDir, "family");
  const program = runCommand({ dir, runDir, isAllowed: () => true, vars: {} }, probeOf(runDir, { argv: ["/bin/sh", "-c", `sleep 1000 & echo $$ $! > ${family}; wait`] }));
  const fiber = Effect.runFork(program);
  await until(() => existsSync(family) && readFileSync(family, "utf8").endsWith("\n"), "the command never wrote who it is");
  const pids = readFileSync(family, "utf8").trim().split(/\s+/u).map(Number);
  assert.deepEqual(pids.map(lives), [true, true]);
  await Effect.runPromise(Fiber.interrupt(fiber));
  assert.deepEqual(pids.map(lives), [false, false], "a process of the group outlived the interrupt");
});

test("endLeft ends the command that a killed driver left at work, by the stream that still has its name, and no other", async () => {
  const { dir, runDir } = scratch();
  const left = async (id: string, isOver: boolean): Promise<readonly number[]> => {
    const stream = join(realpathSync(dir), `command.${encodeURIComponent(id)}.out`);
    const fd = openSync(stream, "w+", 0o600);
    if (isOver) rmSync(stream);
    spawn("/bin/sh", ["-c", `sleep 1000 & echo $$ $! > ${id}; wait`], { cwd: runDir, detached: true, stdio: ["ignore", fd, fd] });
    const file = join(runDir, id);
    await until(() => existsSync(file) && readFileSync(file, "utf8").endsWith("\n"), "the left command never started");
    return readFileSync(file, "utf8").trim().split(/\s+/u).map(Number);
  };
  const [atWork, background] = [await left("a#0", false), await left("b#0", true)];
  await Effect.runPromise(endLeft(realpathSync(dir)));
  await until(() => !atWork.some(lives), "a process of the command at work outlived endLeft");
  assert.deepEqual(background.map(lives), [true, true]);
  process.kill(-(background[0] ?? 0), "SIGKILL");
});

test("an id changes with any change of argv, cwd, env names or stdin, and is the same for the same command", () => {
  let seed = 0x2f6e2b1;
  const next = (): number => {
    seed = (seed * 1103515245 + 12345) % 0x80000000;
    return seed;
  };
  const word = (): string => ["a", "b", "--x", "echo", " ", "\"q\"", "", "é"][next() % 8] ?? "a";
  const base = (): { argv: readonly string[]; cwd: string; env: readonly string[]; stdin: string } => ({
    argv: Array.from({ length: 1 + (next() % 3) }, word),
    cwd: ["", "sub", "sub/deeper", "x y"][next() % 4] ?? "",
    env: Array.from({ length: next() % 3 }, () => (next() % 2 === 0 ? "ALPHA" : "BETA")),
    stdin: ["", "x", "y\n", "{\"n\":1}"][next() % 4] ?? "",
  });
  for (let case_ = 0; case_ < 400; case_ += 1) {
    const one = base();
    assert.equal(allowedAs(one).id, allowedAs({ ...one }).id, "the same command got two ids");
    const changed = [
      { ...one, argv: [...one.argv, word()] },
      { ...one, argv: one.argv.slice(0, -1) },
      { ...one, cwd: one.cwd === "" ? "sub" : "" },
      { ...one, env: [...one.env, "GAMMA"] },
      { ...one, env: [...one.env, "OMEGA"] },
      { ...one, stdin: `${one.stdin}z` },
    ];
    for (const other of changed) assert.notEqual(allowedAs(other).id, allowedAs(one).id, JSON.stringify({ one, other }));
  }
});

test("allowedIn asks for a yes to each exec command it has not kept, and refuses the ones whose variable is not set", () => {
  const graph = { name: "g", nodes: [
    { id: "a", type: "exec", argv: ["/bin/echo"] },
    { id: "b", type: "exec", argv: ["/bin/echo", "hi"], cwd: "sub" },
    { id: "c", type: "agent", goal: "x" },
  ] } as unknown as Parameters<typeof allowedIn>[0];
  const needed = allowedIn(graph);
  assert.ok(needed._tag === "Failure", "a graph with unnamed commands was allowed");
  const { commands } = needed.failure.more as { readonly commands: readonly { readonly approve: string; readonly steps: readonly string[]; readonly asks: string }[] };
  assert.deepEqual([needed.failure.type, commands.map(({ steps }) => steps)], ["exec_approval_required", [["a"], ["b"]]]);
  const ok = allowedIn(graph, commands.map(({ approve }) => approve));
  assert.ok(ok._tag === "Success" && ok.success.length === 2);
  const kept = allowedIn(graph, [], () => true);
  assert.ok(kept._tag === "Success");
  const withVar = { name: "g", nodes: [{ id: "v", type: "exec", argv: ["/bin/echo"], env: ["WEEF_TEST_NOT_SET_ANYWHERE"] }] } as unknown as Parameters<typeof allowedIn>[0];
  const missing = allowedIn(withVar);
  assert.ok(missing._tag === "Failure" && missing.failure.type === "exec_env_missing");
});
