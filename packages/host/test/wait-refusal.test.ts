import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { openLaunch } from "@weefco/weef-core";
import { runLaunch } from "../../core/src/engine/run-state.ts";
import type { JsonObject } from "../../core/src/grammar/types.ts";
import { createStore } from "../src/store.ts";
import { box, type Said } from "./support/box.ts";

type Row = { readonly node?: string; readonly field?: string; readonly msg?: string };

const rowsOf = (said: Said): readonly Row[] => {
  const refused = said.out?.refused;
  assert.ok(refused !== undefined, `expected a refusal, got ${String(said.code)}: ${said.stderr}${JSON.stringify(said.out)}`);
  return refused.errors as readonly Row[];
};

const waitRow = (said: Said): Row => {
  const row = rowsOf(said).find((one) => one.field === "wait.timeout_s");
  assert.ok(row !== undefined, `no wait.timeout_s row: ${JSON.stringify(said.out)}`);
  return row;
};

const graph = (id: string, wait: unknown, more: object = {}): Record<string, unknown> =>
  ({ name: "wait", nodes: [{ id, type: "gate", wait }], ...more });

test("validate refuses a wait deadline at or below its wait, naming the step and both numbers", async () => {
  const at = box();
  const cases = [
    ["check", { until_argv: ["/usr/bin/false"], every_s: 2, wait_s: 20, timeout_s: 5 }, ["5", "20"]],
    ["timer", { wait_s: 20, timeout_s: 5 }, ["5", "20"]],
    ["equal", { until_argv: ["/usr/bin/false"], wait_s: 20, timeout_s: 20 }, ["20", "20"]],
    ["fraction", { wait_s: 3600.0002, timeout_s: 3600.0001 }, ["3600.0001", "3600.0002"]],
  ] as const;
  for (const [kind, wait, numbers] of cases) {
    const said = await at.weef("validate", at.file(`${kind}.json`, graph("clock", wait)));
    assert.equal(said.code, 2, `${kind}: ${said.stderr}${JSON.stringify(said.out)}`);
    const row = waitRow(said);
    assert.equal(row.node, "clock", kind);
    const msg = String(row.msg);
    assert.ok(msg.includes(`timeout_s (${numbers[0]})`), `${kind}: ${msg}`);
    assert.ok(msg.includes(`wait_s (${numbers[1]})`), `${kind}: ${msg}`);
    assert.match(msg, /deadline at or before the wait can never finish/u, kind);
    assert.match(String(said.out.refused.error), /node clock/u, kind);
  }
});

test("a check with wait_s of 3600 or more needs its own timeout_s, and the refusal says what to write", async () => {
  const at = box();
  for (const waitS of [3600, 7200]) {
    const said = await at.weef("validate", at.file(`default-${String(waitS)}.json`, graph("clock", { until_argv: ["/usr/bin/false"], every_s: 60, wait_s: waitS })));
    assert.equal(said.code, 2, `${String(waitS)}: ${said.stderr}${JSON.stringify(said.out)}`);
    const row = waitRow(said);
    assert.equal(row.node, "clock");
    const msg = String(row.msg);
    assert.ok(msg.includes("timeout_s (3600"), msg);
    assert.ok(msg.includes(`wait_s (${String(waitS)})`), msg);
    assert.match(msg, /write a timeout_s above the wait_s/u, msg);
  }
  const atCap = await at.weef("validate", at.file("default-86400.json", graph("clock", { until_argv: ["/usr/bin/false"], every_s: 60, wait_s: 86400 })));
  assert.equal(atCap.code, 2, `${atCap.stderr}${JSON.stringify(atCap.out)}`);
  const capMsg = String(waitRow(atCap).msg);
  assert.ok(capMsg.includes("wait_s (86400)"), capMsg);
  assert.match(capMsg, /wait_s is at the 86400 cap; lower wait_s below 86400/u, capMsg);
  assert.doesNotMatch(capMsg, /write a timeout_s above the wait_s/u, capMsg);
  const accepted = [
    { wait_s: 7200 },
    { wait_s: 20, timeout_s: 21 },
    { until_argv: ["/usr/bin/false"], every_s: 60, wait_s: 7200, timeout_s: 7201 },
    { until_argv: ["/usr/bin/false"], every_s: 60, wait_s: 30 },
  ];
  for (const [index, wait] of accepted.entries()) {
    const said = await at.weef("validate", at.file(`ok-${String(index)}.json`, graph("clock", wait)));
    assert.equal(said.code, 0, `${JSON.stringify(wait)}: ${said.stderr}${JSON.stringify(said.out)}`);
  }
});

test("run and amend refuse an impossible wait before anything is written", async () => {
  const at = box();
  const badCases = [
    ["timer", { wait_s: 20, timeout_s: 5 }],
    ["check", { until_argv: ["/usr/bin/false"], every_s: 2, wait_s: 20, timeout_s: 5 }],
    ["default", { until_argv: ["/usr/bin/false"], every_s: 2, wait_s: 3600 }],
  ] as const;
  for (const [kind, wait] of badCases) {
    const fresh = await at.weef("run", at.file(`bad-${kind}.json`, graph("clock", wait)));
    assert.equal(fresh.code, 2, `${kind}: ${fresh.stderr}${JSON.stringify(fresh.out)}`);
    const row = waitRow(fresh);
    assert.equal(row.node, "clock", kind);
    if (kind === "default") assert.match(String(row.msg), /write a timeout_s above the wait_s/u, kind);
    assert.match(String(fresh.out.refused.error), /node clock/u, kind);
  }
  assert.deepEqual(at.runs(), []);

  const run = await at.start([{ id: "e", type: "echo", output: { ok: true } }]);
  await at.ok("wait", run);
  for (const [kind, wait] of badCases) {
    const amended = await at.weef("amend", run, "--graph", at.file(`amend-${kind}.json`, graph("clock", wait)));
    assert.equal(amended.code, 2, `${kind}: ${amended.stderr}${JSON.stringify(amended.out)}`);
    assert.equal(waitRow(amended).node, "clock", kind);
    assert.equal((await at.ok("status", run)).status, "done", kind);
  }
});

test("validate judges a selected by wait, and run refuses an impossible selection", async () => {
  const at = box();
  const by = at.file("by.json", {
    name: "by",
    params: { mode: { kind: "tune", domain: ["good", "bad"], default: "good" } },
    nodes: [{ id: "clock", type: "gate", by: { mode: {
      good: { wait: { wait_s: 0.05 } },
      bad: { wait: { until_argv: ["/usr/bin/false"], every_s: 2, wait_s: 20, timeout_s: 5 } },
    } } }],
  });
  const badDefault = at.file("by-bad-default.json", {
    name: "by",
    params: { mode: { kind: "tune", domain: ["good", "bad"], default: "bad" } },
    nodes: [{ id: "clock", type: "gate", by: { mode: {
      good: { wait: { wait_s: 0.05 } },
      bad: { wait: { until_argv: ["/usr/bin/false"], every_s: 2, wait_s: 20, timeout_s: 5 } },
    } } }],
  });
  const refused = async (said: Said): Promise<void> => {
    assert.equal(said.code, 2, `${said.stderr}${JSON.stringify(said.out)}`);
    const row = waitRow(said);
    assert.equal(row.node, "clock");
    assert.match(String(row.msg), /timeout_s \(5\).*wait_s \(20\)/u);
    assert.match(String(said.out.refused.error), /node clock/u);
  };
  const defaulted = await at.weef("validate", by);
  assert.equal(defaulted.code, 0, `${defaulted.stderr}${JSON.stringify(defaulted.out)}`);
  const goodAtValidate = await at.weef("validate", by, "--values", '{"mode":"good"}');
  assert.equal(goodAtValidate.code, 0, `${goodAtValidate.stderr}${JSON.stringify(goodAtValidate.out)}`);
  await refused(await at.weef("validate", by, "--values", '{"mode":"bad"}'));
  await refused(await at.weef("validate", badDefault));
  const goodOverBadDefault = await at.weef("validate", badDefault, "--values", '{"mode":"good"}');
  assert.equal(goodOverBadDefault.code, 0, `${goodOverBadDefault.stderr}${JSON.stringify(goodOverBadDefault.out)}`);
  await refused(await at.weef("run", by, "--values", '{"mode":"bad"}'));
  const good = await at.weef("run", by, "--values", '{"mode":"good"}');
  assert.equal(good.code, 0, `${good.stderr}${JSON.stringify(good.out)}`);
  assert.equal((await at.ok("wait", String(good.out.run), "--timeout", "10")).status, "done");
});

test("amend judges a by wait by the value the run was started with", async () => {
  const at = box();
  const make = (badCase: boolean): Record<string, unknown> => ({
    name: "by",
    params: { mode: { kind: "tune", domain: ["good", "other"], default: "other" } },
    nodes: [{ id: "clock", type: "gate", by: { mode: {
      good: { wait: badCase ? { wait_s: 20, timeout_s: 5 } : { wait_s: 0.05 } },
      other: { wait: { wait_s: 0.05 } },
    } } }],
  });
  const started = await at.weef("run", at.file("start.json", make(false)), "--values", '{"mode":"good"}');
  assert.equal(started.code, 0, `${started.stderr}${JSON.stringify(started.out)}`);
  const run = String(started.out.run);
  await at.ok("wait", run, "--timeout", "10");
  const next = at.file("next.json", make(true));
  const validated = await at.weef("validate", next);
  assert.equal(validated.code, 0, `${validated.stderr}${JSON.stringify(validated.out)}`);
  const amended = await at.weef("amend", run, "--graph", next);
  assert.equal(amended.code, 2, `${amended.stderr}${JSON.stringify(amended.out)}`);
  const row = waitRow(amended);
  assert.equal(row.node, "clock");
  assert.match(String(row.msg), /timeout_s \(5\).*wait_s \(20\)/u);
});

/** A run of a graph the door of an older weef accepted, written whole into this home. */
function stored(at: ReturnType<typeof box>, id: string, document: JsonObject): void {
  const dir = join(at.home, "runs", id);
  const launch = runLaunch({ graph: document }, {
    model: { provider: "none", modelId: "none" }, restartLimit: 0, caps: { maxConcurrency: 1, maxItemConcurrency: 1 },
  });
  const files = { read: () => undefined, count: () => 0, answer: () => undefined };
  const run = openLaunch(launch, join(dir, "run"), { nowMs: Date.now(), draw: () => 0, files });
  createStore(dir, { harness: "standin", depth: 1, createdAtMs: Date.now() }, run, []);
  mkdirSync(join(dir, "run"), { recursive: true });
}

test("a run an older weef started with an impossible wait is not stranded", async () => {
  const at = box();
  const id = "old-wait-run";
  const document = {
    name: "old",
    nodes: [{ id: "clock", type: "gate", wait: { until_argv: ["/usr/bin/false"], every_s: 60, wait_s: 3600 } }],
  } as unknown as JsonObject;
  stored(at, id, document);
  const status = await at.weef("status", id);
  assert.equal(status.code, 0, `${status.stderr}${JSON.stringify(status.out)}`);
  assert.deepEqual([status.out.status, status.out.steps.clock.state], ["interrupted", "running"]);
  const ticked = await at.weef("tick");
  assert.equal(ticked.code, 0, `${ticked.stderr}${JSON.stringify(ticked.out)}`);
  assert.ok(ticked.out.started.includes(id), JSON.stringify(ticked.out));
  const stopped = await at.weef("stop", id);
  assert.equal(stopped.code, 0, `${stopped.stderr}${JSON.stringify(stopped.out)}`);
  const waited = await at.weef("wait", id, "--timeout", "10");
  assert.equal(waited.out.status, "stopped", JSON.stringify(waited.out));
});
