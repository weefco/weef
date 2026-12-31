import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { agent, box, CLI, until } from "./support/box.ts";

const holds = { "a#0": { says: { ok: true }, holds: true }, "b#0": { says: { ok: true }, holds: true }, "c#0": { says: { ok: true }, holds: true } };

test("an agent may not stop, kill, amend, retry or release its own run or one above it, and may stop and release the run it started", async () => {
  const at = box(holds);
  const top = await at.start([agent("a")]);
  await until(at.calls, (all) => all.length === 1);
  const inner = String((await at.weefAs({ WEEF_RUN: top }, "run", at.graph([agent("b")]))).out.run);
  await until(at.calls, (all) => all.length === 2);
  const patch = at.file("patch.json", { patch: {} });
  const own = { WEEF_RUN: inner };
  const tries = [
    ["stop", inner],
    ["kill", inner, "b"],
    ["amend", inner, "--patch", patch],
    ["release", inner, "g", "yes"],
    ["retry", inner],
    ["stop", top],
    ["kill", top, "a"],
    ["release", top, "g", "yes"],
    ["retry", top],
  ] as const;
  for (const args of tries) {
    const { code, out } = await at.weefAs(own, ...args);
    assert.deepEqual([code, out?.refused?.errorType], [2, "own_run"], `${args.join(" ")}: ${JSON.stringify(out)}`);
    assert.match(out.refused.error, new RegExp(`may not ${args[0]} `, "u"));
  }
  assert.equal((await at.ok("status", inner)).status, "running");
  assert.equal((await at.ok("status", top)).status, "running");
  const child = await at.weefAs(own, "run", at.graph([agent("c")]));
  assert.equal(child.code, 0, child.stderr);
  assert.equal((await at.weefAs(own, "stop", String(child.out.run))).code, 0);
  assert.equal((await at.ok("status", String(child.out.run))).status, "stopped");
  const gateChild = await at.weefAs(own, "run", at.graph([{ id: "g", type: "gate", question: "Go?", options: ["yes", "no"] }]));
  assert.equal(gateChild.code, 0, gateChild.stderr);
  const gateRun = String(gateChild.out.run);
  assert.equal((await at.ok("wait", gateRun)).status, "held");
  assert.equal((await at.weefAs(own, "release", gateRun, "g", "yes")).code, 0);
  assert.equal((await at.ok("wait", gateRun)).status, "done");
  assert.equal((await at.ok("status", inner)).status, "running");
  // Whoever owns the runs, with no run of their own, stops them.
  assert.equal((await at.weef("stop", inner)).code, 0);
  assert.equal((await at.ok("status", inner)).status, "stopped");
  assert.equal((await at.weef("stop", top)).code, 0);
  assert.equal((await at.ok("status", top)).status, "stopped");
});

test("the command of a step and the check of a gate have WEEF_RUN, and neither may stop, release or retry the run it is of", async () => {
  const at = box({});
  const tryIt = (name: string): readonly string[] => {
    const one = (verb: string, ...more: readonly string[]): string => {
      const file = join(at.home, `${name}.${verb}`);
      return `'${process.execPath}' '${CLI}' ${verb} "$WEEF_RUN"${more.map((word) => ` '${word}'`).join(" ")} > '${file}'; echo $? >> '${file}'`;
    };
    return ["/bin/sh", "-c", `${one("stop")}; ${one("release", "g", "yes")}; ${one("retry")}; exit 0`];
  };
  const file = at.graph([
    { id: "command", type: "exec", argv: tryIt("command") },
    { id: "check", type: "gate", wait: { timeout_s: 30, until_argv: tryIt("check") } },
  ]);
  const asked = await at.weef("run", file);
  const approved = asked.out?.refused?.commands ?? [];
  const { code, stderr, out } = await at.weef("run", file, "--approve", approved.map(({ approve }: { approve: string }) => approve).join(","));
  assert.equal(code, 0, stderr);
  const run = String(out.run);
  assert.equal((await at.ok("wait", run)).status, "done");
  for (const name of ["command", "check"]) {
    for (const verb of ["stop", "release", "retry"]) {
      const text = readFileSync(join(at.home, `${name}.${verb}`), "utf8").trim();
      const last = text.lastIndexOf("\n");
      const said = JSON.parse(text.slice(0, last)) as { readonly refused?: { readonly errorType?: string; readonly error?: string } };
      assert.deepEqual([text.slice(last + 1), said.refused?.errorType], ["2", "own_run"], `${name} ${verb}: ${text}`);
    }
  }
});
