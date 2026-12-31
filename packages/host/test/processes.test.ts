import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import * as Effect from "effect/Effect";
import { endLeft } from "../src/exec.ts";
import { hasPlace, holdersOf, isAt, killGroup, look, startOf, table, type Proc } from "../src/processes.ts";
import { diskHere, refuseFolded, type NameDisk } from "../src/launch.ts";
import { agent, box } from "./support/box.ts";

const hasProc = existsSync("/proc/self/stat");
const hasPs = spawnSync("ps", ["-A", "-o", "pid="], { encoding: "utf8" }).status === 0;
const hasLsof = spawnSync("lsof", ["-v"], { encoding: "utf8" }).error === undefined;
const both = !hasProc ? "this machine has no /proc, which the two fills are held against" : !hasPs ? "this machine has no ps, which the table is held against" : false;

const lives = async (pid: number): Promise<boolean> => {
  for (let tries = 0; tries < 200; tries += 1) {
    if (look().startOf(pid) !== undefined) return true;
    await sleep(20);
  }
  return false;
};

/** Whether the process has come to its command: one that has just been started has no arguments for a moment. */
const works = async (pid: number, place: string): Promise<boolean> => {
  for (let tries = 0; tries < 200; tries += 1) {
    if (look().isAt(pid, place)) return true;
    await sleep(20);
  }
  return false;
};

const departed = async (pid: number): Promise<boolean> => {
  for (let tries = 0; tries < 200; tries += 1) {
    if (look().startOf(pid) === undefined) return true;
    await sleep(20);
  }
  return false;
};

test("the two fills of the table agree on a parent with children, a zombie and arguments with blanks and quotes", { skip: both }, async (t) => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 4000)", "arg with blanks", 'quo"te', "it's"], { stdio: "ignore" });
  const parent = spawn("/bin/sh", ["-c", "sleep 3 & sleep 4; :"], { stdio: "ignore" });
  // A child that ended and is not yet reaped: its parent is stuck in a synchronous wait.
  const zombie = spawn(process.execPath, ["-e", "const { spawn } = require('node:child_process'); spawn('true', { stdio: 'ignore' }); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000)"], { stdio: "ignore" });
  t.after(() => { for (const one of [child, parent, zombie]) one.kill("SIGKILL"); });
  assert.ok(await works(child.pid ?? 0, "it's"), "the child is at work");
  assert.ok(await works(parent.pid ?? 0, "-c"), "the parent is at work");
  const kids = (): readonly number[] => table("proc").filter((one) => one.parent === parent.pid && one.args[0] === "sleep").map((one) => one.pid);
  for (let tries = 0; kids().length < 2 && tries < 200; tries += 1) await sleep(20);
  assert.equal(kids().length, 2, "the two children of the parent are at their command");
  const of = new Map(table("ps").map((one) => [one.pid, one] as const));
  const fromProc = look("proc");
  for (const pid of [child.pid ?? 0, parent.pid ?? 0, ...kids()]) {
    const there = of.get(pid);
    assert.ok(there !== undefined, `ps knows ${String(pid)}`);
    assert.deepEqual([there.parent, there.group], [fromProc.of(pid)?.parent, fromProc.of(pid)?.group], `parent and group of ${String(pid)}`);
    assert.equal(there.command, (fromProc.of(pid)?.args ?? []).join(" "), `command line of ${String(pid)}`);
  }
  const mine = of.get(child.pid ?? 0);
  assert.ok(mine !== undefined && hasPlace(mine.command, "arg with blanks") && hasPlace(mine.command, 'quo"te'), `the arguments stand as one text: ${mine?.command ?? ""}`);
  // The state of a process that has just started differs between two looks on its own; the zombie is the one that holds still.
  const zombieRow = (rows: readonly Proc[]): Proc | undefined => rows.find((one) => one.parent === zombie.pid && one.state === "Z");
  for (let tries = 0; zombieRow(table("proc")) === undefined && tries < 200; tries += 1) await sleep(20);
  assert.ok(zombieRow(table("proc")) !== undefined, "proc shows the zombie");
  assert.ok(zombieRow(table("ps")) !== undefined, "ps shows the zombie");
});

test("one look of the table on this machine knows a child with a blank in its argument, its parent and its group, and its start time stays the same", { skip: !hasProc && !hasPs && "this machine can fill the table neither way" }, async (t) => {
  const child = spawn("/bin/sleep", ["30"], { stdio: "ignore", detached: true });
  t.after(() => { child.kill("SIGKILL"); });
  const pid = child.pid ?? 0;
  assert.ok(await works(pid, "/bin/sleep"), "the child is at work");
  const first = look();
  const one = first.of(pid);
  assert.ok(one !== undefined && first.startOf(pid) !== undefined, "the child is in the table");
  assert.deepEqual([one.parent, one.group], [process.pid, pid], "parent and group of the child");
  assert.equal(first.isAt(pid, "/bin/sleep"), true, "an argument of the child is its place");
  assert.equal(first.isAt(pid, "/bin/sle"), false, "half an argument is no place");
  const started = first.startOf(pid);
  await sleep(50);
  assert.equal(look().startOf(pid), started, "the start time of a process stays the same");
  assert.ok(started !== undefined && started !== "");
  // Its arguments as one text hold the place only for the way that gives them whole.
  const arg = "an argument with blanks";
  const marked = spawn(process.execPath, ["-e", "setTimeout(() => {}, 4000)", arg], { stdio: "ignore" });
  t.after(() => { marked.kill("SIGKILL"); });
  assert.ok(await works(marked.pid ?? 0, arg), "the marked child is at work");
  assert.equal(look().isAt(marked.pid ?? 0, arg), true, "the marked child is at its argument");
});

test("the processes that work on a folder right below a root are found in a home with a blank in its path, on both ways", { skip: both }, async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "weef-blank-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "a home", "rounds");
  const mine = join(root, "a%230%2F1");
  const deeper = join(root, "b%230%2F1", "sub");
  mkdirSync(deeper, { recursive: true });
  const one = spawn(process.execPath, ["-e", "setTimeout(() => {}, 4000)", mine], { stdio: "ignore" });
  const two = spawn(process.execPath, ["-e", "setTimeout(() => {}, 4000)", deeper], { stdio: "ignore" });
  t.after(() => { one.kill("SIGKILL"); two.kill("SIGKILL"); });
  assert.ok(await works(one.pid ?? 0, mine) && await works(two.pid ?? 0, deeper), "the two children are at work");
  for (const how of ["proc", "ps"] as const) {
    const seen = look(how);
    assert.equal(seen.isAt(one.pid ?? 0, mine), true, `isAt on the ${how} way`);
    const found = seen.allIn(root);
    assert.ok(found.includes(one.pid ?? 0), `the child on the folder is found on the ${how} way`);
    assert.ok(!found.includes(two.pid ?? 0), `the child on a folder deeper than one is not found on the ${how} way`);
    assert.ok(!found.includes(process.pid), `this process is not found on the ${how} way`);
  }
});

test("holders by the streams on the ps way are the command and never this process, with the folder there and with it gone", { skip: !hasPs ? "ps is needed" : !hasLsof ? "lsof is not here, which is what the ps way asks about stream files" : false }, async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "weef-holders-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, "run");
  mkdirSync(dir);
  const out = join(dir, "command.x.out");
  const fd = openSync(out, "w+", 0o600);
  const child = spawn("/bin/sleep", ["1000"], { stdio: ["ignore", fd, "ignore"], detached: true });
  t.after(() => { child.kill("SIGKILL"); });
  assert.ok(await lives(child.pid ?? 0), "the child is at work");
  const pid = child.pid ?? 0;
  for (const how of hasProc ? (["proc", "ps"] as const) : (["ps"] as const)) {
    const there = holdersOf(dir, "command.", false, how);
    assert.deepEqual([there.includes(pid), there.includes(process.pid)], [true, false], `holders with the folder there on the ${how} way: ${JSON.stringify(there)}`);
    assert.deepEqual([...there].sort(), [pid], `only the command holds the stream on the ${how} way: ${JSON.stringify(there)}`);
  }
  rmSync(dir, { recursive: true });
  for (const how of hasProc ? (["proc", "ps"] as const) : (["ps"] as const)) {
    const there = holdersOf(dir, "command.", true, how);
    assert.deepEqual([there.includes(pid), there.includes(process.pid)], [true, false], `holders with the folder gone on the ${how} way: ${JSON.stringify(there)}`);
  }
  child.kill("SIGKILL");
});

test("endLeft on the ps way ends the command by its stream and by a pid file with the five-word start of ps, and never this process", { skip: !hasPs ? "ps is needed" : !hasLsof ? "lsof is not here, which is what the ps way asks about stream files" : false }, async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "weef-endleft-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, "run");
  mkdirSync(dir);
  const fd = openSync(join(dir, "command.a.out"), "w+", 0o600);
  const held = spawn("/bin/sleep", ["1000"], { stdio: ["ignore", fd, "ignore"], detached: true });
  t.after(() => { held.kill("SIGKILL"); });
  assert.ok(await lives(held.pid ?? 0), "the command is at work");
  await Effect.runPromise(endLeft(dir, false, "ps"));
  assert.equal(await departed(held.pid ?? 0), true, "the command holding its stream outlived endLeft");
  const dir2 = join(base, "run2");
  mkdirSync(dir2);
  const quiet = spawn("/bin/sleep", ["1000"], { stdio: "ignore", detached: true });
  t.after(() => { quiet.kill("SIGKILL"); });
  assert.ok(await lives(quiet.pid ?? 0), "the quiet command is at work");
  const born = look("ps").startOf(quiet.pid ?? 0);
  assert.ok(born !== undefined, "ps tells the start time");
  assert.equal(born.split(" ").length, 5, `the start time of ps is five words: ${born ?? ""}`);
  writeFileSync(join(dir2, "command.b.pid"), `${String(quiet.pid)} ${born ?? ""}`);
  await Effect.runPromise(endLeft(dir2, false, "ps"));
  assert.equal(await departed(quiet.pid ?? 0), true, "the command named only by its pid file outlived endLeft");
  const dir3 = join(base, "run3");
  mkdirSync(dir3);
  const fd3 = openSync(join(dir3, "command.c.out"), "w+", 0o600);
  const gone = spawn("/bin/sleep", ["1000"], { stdio: ["ignore", fd3, "ignore"], detached: true });
  t.after(() => { gone.kill("SIGKILL"); });
  assert.ok(await lives(gone.pid ?? 0), "the command of the gone folder is at work");
  rmSync(dir3, { recursive: true });
  await Effect.runPromise(endLeft(dir3, true, "ps"));
  assert.equal(await departed(gone.pid ?? 0), true, "the command of the gone folder outlived endLeft");
  const dir4 = join(base, "run4");
  mkdirSync(dir4);
  const [nameless, named] = ["command.d.out", "command.e.out"].map((name) => spawn("/bin/sleep", ["1000"], { stdio: ["ignore", openSync(join(dir4, name), "w+", 0o600), "ignore"], detached: true }).pid ?? 0) as [number, number];
  t.after(() => { for (const pid of [nameless, named]) killGroup(pid); });
  assert.ok(await lives(nameless) && await lives(named), "the two commands of the half removed run are at work");
  rmSync(join(dir4, "command.d.out"));
  await Effect.runPromise(endLeft(dir4, true, "ps"));
  assert.deepEqual([await departed(nameless), await departed(named)], [true, true], "a command of the half removed run outlived endLeft");
});

test("a program that has just started lives and one that has just ended does not, whatever was asked a moment before", { skip: hasPs ? false : "this machine has no ps" }, async () => {
  const place = mkdtempSync(join(tmpdir(), "weef-now-"));
  for (const how of hasProc ? ["proc", "ps"] as const : ["ps"] as const) {
    assert.equal(isAt(process.pid, place, how), false);
    for (let nth = 0; nth < 3; nth += 1) {
      const child = spawn("/bin/sh", ["-c", "sleep 30; :", place], { stdio: "ignore" });
      const pid = child.pid ?? 0;
      // For a moment it is a copy of this process, with the arguments of this one.
      for (let tries = 0; !isAt(pid, place, how) && tries < 20; tries += 1) await sleep(5);
      assert.deepEqual([isAt(pid, place, how), startOf(pid, undefined, how) !== undefined], [true, true], `it has just started, by ${how}`);
      child.kill("SIGKILL");
      await new Promise((done) => { child.once("exit", done); });
      assert.deepEqual([isAt(pid, place, how), startOf(pid, undefined, how)], [false, undefined], `it has just ended, by ${how}`);
    }
  }
  rmSync(place, { recursive: true });
});

test("a place stands in a command line between blanks or at its end, and nowhere inside another word", () => {
  assert.equal(hasPlace("/bin/sh -c go /run/a", "/run/a"), true);
  assert.equal(hasPlace("/run/a", "/run/a"), true);
  assert.equal(hasPlace("/bin/sh -c go /run/ab", "/run/a"), false);
  assert.equal(hasPlace("/bin/sh -c go x/run/a", "/run/a"), false);
  assert.equal(hasPlace("/bin/sh -c go", ""), false);
});

test("two steps whose names differ only by case are refused where the disk of the weef home cannot keep them apart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "weef-case-"));
  const folds: NameDisk = { alike: () => true };
  const keeps: NameDisk = { alike: () => false };
  const graph = { nodes: [{ id: "Step" }, { id: "step" }] };
  const refusal = await Effect.runPromise(Effect.result(refuseFolded(graph, dir, folds)));
  assert.equal(refusal._tag, "Failure");
  assert.match(refusal._tag === "Failure" ? refusal.failure.message : "", /Step.*step/u);
  // The words are in the refusal as JSON as well.
  assert.equal(refusal._tag === "Failure" ? refusal.failure.said["errorType"] : "", "graph_invalid");
  const kept = await Effect.runPromise(Effect.result(refuseFolded(graph, dir, keeps)));
  assert.equal(kept._tag, "Success");
  const apart = await Effect.runPromise(Effect.result(refuseFolded({ nodes: [{ id: "a" }, { id: "b" }] }, dir, folds)));
  assert.equal(apart._tag, "Success");
});

test("a question of the disk of the weef home leaves no folder behind, and so do validate and a dry run on a fresh home", async () => {
  const base = mkdtempSync(join(tmpdir(), "weef-home-"));
  const home = join(base, "new", ".weef");
  writeFileSync(join(base, "probe"), "");
  const isAlike = existsSync(join(base, "PROBE"));
  // The probe runs in the folder there already and changes only its own name's case.
  assert.equal(diskHere.alike(home), isAlike);
  assert.equal(existsSync(home), false, "asking the disk made the home");
  assert.deepEqual(readdirSync(base).filter((name) => name.startsWith(".weef-case-")), [], "a probe file was left behind");
  const at = box();
  const file = at.file("graph.json", { name: "case", nodes: [agent("Step"), agent("step")] });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify({ harnesses: { standin: { module: join(import.meta.dirname, "support/standin-adapter.ts") } }, seats: 0 }));
  const before = readdirSync(home);
  const validated = await at.weefAs({ WEEF_HOME: home }, "validate", file);
  assert.equal(validated.code, isAlike ? 2 : 0, validated.stderr);
  const dry = await at.weefAs({ WEEF_HOME: home }, "run", file, "--dry-run");
  assert.equal(dry.code, isAlike ? 2 : 0, dry.stderr);
  assert.deepEqual(readdirSync(home), before, "validate or a dry run left something in the home");
  const fresh = join(base, "fresh", ".weef");
  assert.equal(diskHere.alike(fresh), isAlike);
  assert.equal(existsSync(fresh), false, "the question of the disk made the home");
  const home_ = join(base, "fresh2", ".weef");
  const told = await at.weefAs({ WEEF_HOME: home_ }, "validate", file, "--on", "standin");
  assert.notEqual(told.code, 0);
  assert.equal(existsSync(home_), false, "validate made a home that was not there");
  rmSync(base, { recursive: true, force: true });
  rmSync(at.home, { recursive: true, force: true });
});
