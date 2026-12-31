import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { runOf, takeLane } from "../src/lanes.ts";
import { Refused } from "../src/refused.ts";
import { bareEnv } from "./support/env.ts";

const tempHome = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "weef-lanes-"));
  process.env["WEEF_HOME"] = dir;
  return dir;
};

test("a lane is free until it is taken, has the run it was given, and gives that run back while it is not over", async () => {
  const home = tempHome();
  assert.equal(await Effect.runPromise(runOf("nobody")), undefined);
  const stored: string[] = [];
  const over = (): boolean => stored.length > 0;

  const first = await Effect.runPromise(takeLane("crew/nightly", "run-1", Effect.sync(() => { stored.push("run-1"); }), () => Effect.succeed(!over())));
  assert.equal(first, undefined);
  assert.deepEqual(stored, ["run-1"]);
  assert.equal(await Effect.runPromise(runOf("crew/nightly")), "run-1");
  assert.ok(existsSync(join(home, "lanes.sqlite")));
  assert.ok(existsSync(join(home, "lanes.lock.sqlite")));

  const second = await Effect.runPromise(takeLane("crew/nightly", "run-2", Effect.sync(() => { stored.push("run-2"); }), () => Effect.succeed(!over())));
  assert.equal(second, "run-1");
  assert.deepEqual(stored, ["run-1"]);

  stored.length = 0;
  const third = await Effect.runPromise(takeLane("crew/nightly", "run-3", Effect.sync(() => { stored.push("run-3"); }), () => Effect.succeed(true)));
  assert.equal(third, undefined);
  assert.equal(await Effect.runPromise(runOf("crew/nightly")), "run-3");
  assert.equal(await Effect.runPromise(runOf("other")), undefined);
});

test("a run whose store did not happen leaves its lane free, and the lane names no run that is not there", async () => {
  tempHome();
  await Effect.runPromise(Effect.result(takeLane("k", "run-gone", Effect.fail(new Refused("died here")), () => Effect.succeed(false))));
  assert.equal(await Effect.runPromise(runOf("k")), undefined);
  // A run that is not there is over: a start that asks takes the lane.
  const next = await Effect.runPromise(takeLane("k", "run-next", Effect.void, (id) => Effect.succeed(id !== "run-next")));
  assert.equal(next, undefined);
  assert.equal(await Effect.runPromise(runOf("k")), "run-next");
});

test("of many processes that ask for one lane at once, one gets it and the others are told which run has it", async () => {
  const home = tempHome();
  // The lane has a run that is over, and each of them takes a while to see that: all look before the first one is through.
  await Effect.runPromise(takeLane("crew/nightly", "run-before", Effect.void, () => Effect.succeed(true)));
  const lanes = new URL("../src/lanes.ts", import.meta.url).href;
  const code = `const { takeLane } = await import(${JSON.stringify(lanes)});
const Effect = await import("effect/Effect");
const id = "run-" + process.argv[1];
const said = await Effect.runPromise(takeLane("crew/nightly", id, Effect.void, (held) => Effect.as(Effect.sleep(200), held === "run-before")));
process.stdout.write(said ?? "started");`;
  const answers = await Promise.all(Array.from({ length: 12 }, (_, nth) => new Promise<string>((resolve, reject) => {
    execFile(process.execPath, ["--input-type=module", "-e", code, String(nth)], { cwd: import.meta.dirname, env: { ...bareEnv(), WEEF_HOME: home }, timeout: 60_000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${error.message}\n${stderr}`));
      else resolve(stdout.trim());
    });
  })));
  const mine = answers.filter((one) => one === "started");
  assert.equal(mine.length, 1, answers.join(", "));
  assert.equal(new Set(answers.filter((one) => one !== "started")).size, 1, answers.join(", "));
  assert.equal(await Effect.runPromise(runOf("crew/nightly")), `run-${String(answers.findIndex((one) => one === "started"))}`);
});

test("the lane is not taken by a run whose store did not happen", async () => {
  tempHome();
  const done = await Effect.runPromise(Effect.result(takeLane("k", "run-1", Effect.succeed(undefined), () => Effect.succeed(true))));
  assert.ok(Result.isSuccess(done));
  assert.equal(done.success, undefined);
  assert.equal(await Effect.runPromise(runOf("k")), "run-1");
});
