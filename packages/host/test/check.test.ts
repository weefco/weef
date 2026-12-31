import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as Effect from "effect/Effect";
import type { Probe } from "@weefco/weef-core";
import { runCheck } from "../src/exec.ts";

const dir = mkdtempSync(join(tmpdir(), "weef-host-check-"));

const attempt = (script: string, timeoutS = 0.5): Promise<{ readonly lastExit: number | null; readonly stdoutTail: string; readonly stderrTail: string }> =>
  Effect.runPromise(runCheck(dir, { id: "go/check", gate: "go" as Probe["gate"], argv: ["/bin/sh", "-c", script], cwd: join(dir, "work"), timeoutS }));

test("a check that passes says its exit and the end of what it printed", async () => {
  assert.deepEqual(await attempt("echo spoken; echo noise >&2"), { lastExit: 0, stdoutTail: "spoken\n", stderrTail: "noise\n" });
});

test("a check that fails is its exit code and both streams", async () => {
  assert.deepEqual(await attempt("echo out; echo why >&2; exit 3"), { lastExit: 3, stdoutTail: "out\n", stderrTail: "why\n" });
});

test("a check that outlives its time is killed with its helpers and reported as a timeout", async () => {
  assert.deepEqual(await attempt("sleep 30"), { lastExit: null, stdoutTail: "", stderrTail: "check timed out after 0.5s", cutOff: true });
});

test("a helper that left the group and holds the streams holds up nothing", async () => {
  const away = `'${process.execPath}' -e "require('node:child_process').spawn('sleep', ['3'], { detached: true, stdio: ['ignore', 1, 2] }).unref()"`;
  assert.deepEqual(await attempt(`${away} & exit 0`), { lastExit: 0, stdoutTail: "", stderrTail: "" });
});

test("a check that prints much keeps the last of its stream", async () => {
  const { lastExit, stdoutTail } = await attempt("head -c 5000 /dev/zero | tr '\\0' x; echo last");
  assert.equal(lastExit, 0);
  assert.equal(stdoutTail.length, 400);
  assert.ok(stdoutTail.endsWith("last\n"), JSON.stringify(stdoutTail.slice(-10)));
});

test("a missing folder for the check is made, and a program that cannot start is reported in words", async () => {
  const missing = await Effect.runPromise(runCheck(dir, { id: "go/check", gate: "go" as Probe["gate"], argv: ["/no/such/program"], cwd: join(dir, "deeper", "still"), timeoutS: 1 }));
  assert.equal(missing.lastExit, null);
  assert.match(missing.stderrTail, /ENOENT/u);
  // A bare name is started from the file the door judged, and the words name that file.
  const judged = await Effect.runPromise(runCheck(dir, { id: "go/check", gate: "go" as Probe["gate"], argv: ["no-such-program"], file: "/no/such/program", cwd: join(dir, "deeper", "still"), timeoutS: 1 }));
  assert.equal(judged.lastExit, null);
  assert.match(judged.stderrTail, /ENOENT/u);
  assert.ok(judged.stderrTail.includes("/no/such/program"), judged.stderrTail);
});
