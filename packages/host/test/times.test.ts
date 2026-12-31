import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { agent, box, until } from "./support/box.ts";

/** The document of a run as its store keeps it, rewritten whole. */
function rewriteDocument(home: string, run: string, edit: (document: Record<string, unknown>) => void): void {
  const db = new DatabaseSync(join(home, "runs", run, "run.sqlite"), { timeout: 10_000 });
  try {
    const row = db.prepare("SELECT document FROM run WHERE id = 1").get();
    const document = JSON.parse(String(row?.["document"])) as Record<string, unknown>;
    edit(document);
    db.prepare("UPDATE run SET document = ? WHERE id = 1").run(JSON.stringify(document));
  } finally {
    db.close();
  }
}

/** The notices that its owner's looks have marked as read. */
function sentIn(home: string, run: string): readonly string[] {
  const db = new DatabaseSync(join(home, "runs", run, "run.sqlite"), { timeout: 10_000 });
  try {
    return db.prepare("SELECT notice FROM sent").all().map((row) => String(row["notice"]));
  } finally {
    db.close();
  }
}

test("list and status say when a run began, when it last changed and when it ended, and each step when it began and ended", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const run = await at.start([agent("a"), agent("b", { after: ["a"] })]);
  const said = await at.ok("wait", run);
  const { startedAtMs, changedAtMs, endedAtMs } = said;
  assert.ok(Number.isFinite(startedAtMs) && Number.isFinite(changedAtMs) && Number.isFinite(endedAtMs), JSON.stringify(said));
  assert.ok(startedAtMs <= changedAtMs && changedAtMs <= endedAtMs);
  const { a, b } = said.steps;
  assert.ok(startedAtMs <= a.startedAtMs && a.startedAtMs <= a.endedAtMs && a.endedAtMs <= b.startedAtMs && b.startedAtMs <= b.endedAtMs && b.endedAtMs <= endedAtMs,
    JSON.stringify(said.steps));

  const line = (await at.ok("list")).runs.find((one: { readonly run: string }) => one.run === run);
  assert.deepEqual([line?.startedAtMs, line?.changedAtMs, line?.endedAtMs], [startedAtMs, changedAtMs, endedAtMs]);
  const shown = await at.ok("status", run);
  assert.deepEqual([shown.startedAtMs, shown.changedAtMs, shown.endedAtMs], [startedAtMs, changedAtMs, endedAtMs]);
  assert.deepEqual(shown.steps, said.steps);
  const full = await at.ok("status", run, "--detail");
  assert.deepEqual([full.startedAtMs, full.changedAtMs, full.endedAtMs], [startedAtMs, changedAtMs, endedAtMs]);
  assert.deepEqual([full.view.startedAtMs, full.view.endedAtMs], [startedAtMs, endedAtMs]);
});

test("an agent that is still printing counts as a change", async () => {
  // Its printing outlasts the asks below, so the run is still at work when they are made and wait ends it.
  const at = box({ "a#0": { calls: 40, paceMs: 100, says: { ok: true } } });
  const run = await at.start([agent("a", { timeout: 60 })]);
  const first = await until(() => at.ok("status", run), (one) => one.steps.a?.state === "running" && one.changedAtMs !== undefined);
  await sleep(300);
  const second = await at.ok("status", run);
  assert.ok(second.changedAtMs > first.changedAtMs, `last changed stood at ${String(first.changedAtMs)} while the agent printed`);
  const line = (await at.ok("list")).runs.find((one: { readonly run: string }) => one.run === run);
  assert.ok(line?.changedAtMs > first.changedAtMs, `the line of list stood at ${String(line?.changedAtMs)} while the agent printed`);
  const done = await at.ok("wait", run);
  assert.equal(done.status, "done", JSON.stringify(done));
});

test("what a command prints counts as a change, and every time in a reply is a whole number", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const file = at.graph([{ id: "x", type: "exec", argv: ["/bin/sh", "-c", "for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do echo $i; sleep 0.1; done"] }, agent("a", { after: ["x"] })]);
  const asked = await at.weef("run", file);
  const ids = asked.out.refused.commands.map(({ approve }: { readonly approve: string }) => approve).join(",");
  const run = String((await at.ok("run", file, "--approve", ids)).run);
  const first = await until(() => at.ok("status", run), (one) => one.steps.x?.state === "running" && one.changedAtMs !== undefined);
  await sleep(400);
  const second = await at.ok("status", run);
  assert.ok(second.steps.x.state === "running" && second.changedAtMs > first.changedAtMs, `last changed stood at ${String(first.changedAtMs)} while the command printed`);
  const done = await at.ok("wait", run);
  assert.equal(done.status, "done", JSON.stringify(done));
  const times = [...JSON.stringify([first, second, done, await at.ok("status", run, "--detail"), await at.ok("list")]).matchAll(/"\w+AtMs":([^,}]+)/gu)].map(([, ms]) => Number(ms));
  assert.ok(times.length > 10 && times.every(Number.isInteger), times.filter((ms) => !Number.isInteger(ms)).join(", "));
});

test("a look at a run is no change of it, though it marks what the look read", async () => {
  const at = box({});
  const made = await at.weefAs({ STANDIN_SESSION: "s1" }, "run", at.graph([{ id: "g", type: "gate", question: "Go?", options: ["yes", "no"] }]), "--on", "standin");
  assert.equal(made.code, 0, made.stderr);
  const run = String(made.out.run);
  const held = await until(() => at.ok("status", run), (one) => one.status === "held");
  assert.deepEqual(sentIn(at.home, run), []);
  const looked = await at.weefAs({ STANDIN_SESSION: "s1" }, "status", run);
  assert.equal(looked.code, 0, looked.stderr);
  assert.ok(sentIn(at.home, run).some((id) => id.startsWith("question/")), "the owner's look marked the question as read");
  const after = await at.ok("status", run);
  assert.deepEqual([after.changedAtMs, after.endedAtMs], [held.changedAtMs, held.endedAtMs]);
  await at.ok("release", run, "g", "yes");
  const done = await at.ok("wait", run);
  assert.ok(done.endedAtMs >= after.changedAtMs, JSON.stringify(done));
});

test("a run whose document has no times shows none, and is still read", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const run = await at.start([agent("a")]);
  await at.ok("wait", run);
  rewriteDocument(at.home, run, (document) => {
    delete document["startedAtMs"];
    delete document["endedAtMs"];
    document["times"] = {};
  });
  const shown = await at.ok("status", run);
  assert.deepEqual([shown.run, shown.status, shown.startedAtMs, shown.changedAtMs, shown.endedAtMs], [run, "done", undefined, undefined, undefined]);
  assert.deepEqual(shown.steps, { a: { state: "done" } });
  const line = (await at.ok("list")).runs.find((one: { readonly run: string }) => one.run === run);
  assert.deepEqual([line?.startedAtMs, line?.changedAtMs, line?.endedAtMs], [undefined, undefined, undefined]);
});
