import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { agent, box, driversOf, until } from "./support/box.ts";

test("an answer that is wrong says which step, which answer, and which options", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const run = await at.start([
    { id: "g", type: "gate", question: "First?", options: ["yes", "no"] },
    { id: "h", type: "gate", question: "Second?", options: ["yes", "no"] },
    agent("work", { after: ["g", "h"] }),
  ]);
  assert.equal((await at.ok("wait", run)).status, "held");
  const ghost = await at.weef("release", run, "ghost", "yes");
  assert.deepEqual([ghost.code, ghost.out.refused, ghost.out.why], [3, "not_found", "there is no step 'ghost' in this run"]);
  const notGate = await at.weef("release", run, "work", "yes");
  assert.deepEqual([notGate.code, notGate.out.refused, notGate.out.why], [3, "not_a_gate", "step 'work' is an agent, not a gate"]);
  const wrong = await at.weef("release", run, "g", "maybe");
  assert.deepEqual([wrong.code, wrong.out.refused, wrong.out.options], [3, "not_an_option", ["yes", "no"]]);
  assert.match(wrong.out.why, /'maybe' is not one of gate 'g' options \['yes', 'no'\]/u);
  assert.match(wrong.out.why, /<option>: <detail>/u);

  const first = await at.ok("release", run, "g", "yes: and quickly");
  assert.deepEqual(first, { gate: "g", answer: "yes: and quickly", goesOn: false, revision: 0 });
  await at.ok("wait", run);
  const twice = await at.weef("release", run, "g", "no");
  assert.deepEqual([twice.code, twice.out.refused, twice.out.why], [3, "duplicate", "gate 'g' was already answered: 'yes: and quickly'"]);
  const last = await at.ok("release", run, "h", "no");
  assert.deepEqual(last, { gate: "h", answer: "no", goesOn: true, revision: 0 });
  assert.equal((await at.ok("wait", run)).status, "done");
});

test("kill and stop name the step, and the step and item of a fan-out", async () => {
  const at = box({ "fan#0": { says: { ok: true } }, "*": { says: {}, waitsFor: "never" } });
  const file = at.graph([agent("fan", { fanout: { goal: "do {item}", items: ["p", "q", "r"], quorum_mode: "all" } }), agent("tail", { after: ["fan"] })], { item_concurrency: 3 });
  const { run } = await at.ok("run", file);
  await until(() => at.ok("status", run, "--detail"), (seen) => {
    const items = (seen.view.steps as readonly { id: string; items?: readonly { state: string }[] }[]).find(({ id }) => id === "fan")?.items;
    return items?.[0]?.state === "done" && items[1]?.state === "running" && items[2]?.state === "running";
  });
  const killed = await at.ok("kill", run, "fan");
  assert.deepEqual(killed, { step: "fan", ended: [{ step: "fan", item: 1 }, { step: "fan", item: 2 }], revision: 0 });
  await at.weef("wait", run);

  const stoppedAt = box({ "fan#0": { says: { ok: true } }, "*": { says: {}, waitsFor: "never" } });
  const stoppedFile = stoppedAt.graph(
    [agent("fan", { fanout: { goal: "do {item}", items: ["p", "q", "r"], quorum_mode: "all" } }), agent("tail", { after: ["fan"] })],
    { item_concurrency: 3 },
  );
  const { run: stoppedRun } = await stoppedAt.ok("run", stoppedFile);
  await until(() => stoppedAt.ok("status", stoppedRun, "--detail"), (seen) => {
    const items = (seen.view.steps as readonly { id: string; items?: readonly { state: string }[] }[]).find(({ id }) => id === "fan")?.items;
    return items?.[0]?.state === "done" && items[1]?.state === "running" && items[2]?.state === "running";
  });
  const stopped = await stoppedAt.ok("stop", stoppedRun);
  assert.deepEqual(stopped, { ended: [{ step: "fan", item: 1 }, { step: "fan", item: 2 }], revision: 0 });
  await stoppedAt.weef("wait", stoppedRun);

  const pair = box({ "*": { says: {}, waitsFor: "never" } });
  const nodes = [agent("a"), agent("b")];
  const pairRun = await pair.start(nodes);
  await until(pair.calls, (all) => all.length === 2);
  const stoppedPair = await pair.ok("stop", pairRun);
  assert.deepEqual([...(stoppedPair.ended as readonly { step: string }[])].map(({ step }) => step).sort(), ["a", "b"]);
  assert.equal((await pair.weef("wait", pairRun)).out.status, "stopped");
});

test("a kill of a step that has not started says that it will not start", async () => {
  const at = box({ "*": { says: {}, waitsFor: "never" } });
  const run = await at.start([agent("a"), agent("b", { after: ["a"] })]);
  await until(at.calls, (all) => all.length === 1);
  const killed = await at.ok("kill", run, "b");
  assert.deepEqual(killed, { step: "b", says: "step 'b' will not start", revision: 0 });
  await at.ok("stop", run);
  await at.weef("wait", run);
});

test("amend and diff name what was added, changed and removed", async () => {
  const at = box({ "*": { says: {}, waitsFor: "never" } });
  const run = await at.start([agent("a"), agent("b", { after: ["a"] }), agent("c", { after: ["a"] })]);
  await until(at.calls, (all) => all.some(({ key }) => key === "a#0"));
  const next = at.file("next.json", { name: "box", nodes: [agent("a"), agent("b", { after: ["a"], goal: "Do b another way." }), agent("n")] });
  const diff = await at.ok("diff", run, "--graph", next);
  assert.deepEqual([diff.added, diff.changed, diff.removed, diff.again], [["n"], ["b"], ["c"], []]);
  const amend = await at.ok("amend", run, "--graph", next);
  assert.deepEqual([amend.added, amend.changed, amend.removed, amend.again], [["n"], ["b"], ["c"], []]);
  await at.ok("stop", run);
  await at.weef("wait", run);
});

test("an amendment that changes only a limit names the step as changed", async () => {
  const at = box({ "*": { says: {}, waitsFor: "never" } });
  const run = await at.start([agent("a"), agent("b", { after: ["a"] })]);
  await until(at.calls, (all) => all.some(({ key }) => key === "a#0"));
  const patch = at.file("patch.json", { nodes: { b: { max_turns: 7 } } });
  const diff = await at.ok("diff", run, "--patch", patch);
  assert.deepEqual([diff.changed, diff.added, diff.removed], [["b"], undefined, undefined]);
  await at.ok("stop", run);
  await at.weef("wait", run);
});

test("an amendment takes a stopped run up and names the steps that have no result", async () => {
  const at = box({ "a#0": { says: { ok: true } }, "*": { says: {}, waitsFor: "never" } });
  const file = at.graph([agent("a"), agent("b"), agent("c")]);
  const { run } = await at.ok("run", file);
  await until(() => at.ok("status", run), ({ steps }) => steps.a.state === "done" && steps.b.state === "running" && steps.c.state === "running");
  await at.ok("stop", run);
  assert.equal((await at.weef("wait", run)).out.status, "stopped");
  const diff = await at.ok("diff", run, "--graph", file);
  assert.deepEqual([diff.again, diff.pending], [[], ["b", "c"]]);
  const amend = await at.ok("amend", run, "--graph", file);
  assert.deepEqual(amend, { again: [], pending: ["b", "c"], revision: 1 });
  await at.ok("stop", run);
  await at.weef("wait", run);
});

test("retry on a run that waits for an answer names the gate and what moves it", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const run = await at.start([{ id: "go", type: "gate", question: "Go?", options: ["yes", "no"] }, agent("a", { after: ["go"] })]);
  assert.equal((await at.ok("wait", run)).status, "held");
  const retried = await at.weef("retry", run);
  assert.deepEqual([retried.code, retried.out.refused, retried.out.why], [3, "held", "the run waits for an answer at gate 'go': release 'go' to go on"]);
  await at.ok("release", run, "go", "yes");
  assert.equal((await at.ok("wait", run)).status, "done");
});

test("a kill of a step waiting for a seat says that it will not start", async () => {
  const at = box({ "*": { says: {}, waitsFor: "never" } }, { seats: 1 });
  const busy = await at.start([agent("busy")]);
  await until(at.calls, (all) => all.length === 1);
  const queued = await at.start([agent("queued")]);
  await until(() => at.ok("status", queued), (seen) => seen.steps.queued.state === "pending");
  const killed = await at.ok("kill", queued, "queued");
  assert.deepEqual(killed, { step: "queued", says: "step 'queued' will not start", revision: 0 });
  assert.equal(at.calls().some(({ key }) => key.startsWith("queued#")), false, "the queued step was sent a prompt");
  await at.weef("wait", queued);
  await at.ok("stop", busy);
  await at.weef("wait", busy);
});

test("a run whose answer lets work go on beside another open gate goes on", async () => {
  const at = box({ "*": { says: { done: true }, waitsFor: "open" } });
  const run = await at.start([
    { id: "g", type: "gate", question: "First?", options: ["yes", "no"] },
    { id: "h", type: "gate", question: "Second?", options: ["yes", "no"] },
    agent("after_g", { after: ["g"] }),
    agent("after_h", { after: ["h"] }),
    agent("last", { after: ["after_g", "after_h"] }),
  ]);
  assert.equal((await at.ok("wait", run)).status, "held");
  const first = await at.ok("release", run, "g", "yes");
  assert.deepEqual(first, { gate: "g", answer: "yes", goesOn: true, revision: 0 });
  await until(at.calls, (all) => all.some(({ key }) => key === "after_g#0"));
  await at.ok("stop", run);
  await at.weef("wait", run);
});

test("release after the run is over keeps the specific refusal and the previous answer", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const run = await at.start([
    { id: "g", type: "gate", question: "Go?", options: ["yes", "no"] },
    agent("a", { after: ["g"] }),
  ]);
  assert.equal((await at.ok("wait", run)).status, "held");
  await at.ok("release", run, "g", "yes");
  assert.equal((await at.ok("wait", run)).status, "done");
  const twice = await at.weef("release", run, "g", "no");
  assert.deepEqual([twice.code, twice.out.refused, twice.out.why], [3, "duplicate", "gate 'g' was already answered: 'yes'"]);
  const agentStep = await at.weef("release", run, "a", "no");
  assert.deepEqual([agentStep.code, agentStep.out.refused, agentStep.out.why], [3, "not_a_gate", "step 'a' is an agent, not a gate"]);
  const ghost = await at.weef("release", run, "nope", "yes");
  assert.deepEqual([ghost.code, ghost.out.refused, ghost.out.why], [3, "not_found", "there is no step 'nope' in this run"]);
  assert.equal((await at.ok("status", run)).status, "done");
});

test("release on a gate that failed or was skipped names the gate and its status", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const file = at.graph([
    { id: "ask", type: "gate", question: "Ship?", options: ["ship", "hold"] },
    { id: "why", type: "gate", after: ["ask"], when: "out.ask.answer == 'hold'", skip_ok: true, question: "Why?", options: ["a", "b"] },
    agent("ship", { after: ["ask"], when: "out.ask.answer == 'ship'", skip_ok: true }),
  ]);
  const { run } = await at.ok("run", file);
  assert.equal((await at.ok("wait", run)).status, "held");
  await at.ok("release", run, "ask", "ship");
  assert.equal((await at.ok("wait", run)).status, "done");
  const skipped = await at.weef("release", run, "why", "a");
  assert.deepEqual([skipped.code, skipped.out.refused, skipped.out.why],
    [3, "step_over", "gate 'why' is over: skipped"]);
  assert.equal((await at.ok("status", run)).steps.why.state, "skipped");

  const timed = box({ "*": { says: { ok: true } } });
  const cutFile = timed.graph([{ id: "cut", type: "gate", wait: { until_argv: ["/usr/bin/false"], every_s: 1, timeout_s: 1 } }]);
  const approved = (await timed.weef("run", cutFile)).out.refused.commands[0].approve;
  const { run: cutRun } = await timed.ok("run", cutFile, "--approve", approved);
  assert.equal((await timed.weef("wait", cutRun)).out.status, "failed");
  const failed = await timed.weef("release", cutRun, "cut", "yes");
  assert.deepEqual([failed.code, failed.out.refused, failed.out.why],
    [3, "step_over", "gate 'cut' is over: failed"]);
  assert.equal((await timed.ok("status", cutRun)).steps.cut.state, "failed");
});

test("amend names a changed step's fields, the steps that keep running, and invalidated results", async () => {
  const pending = box({ "a": { says: {}, waitsFor: "never" }, "*": { says: {}, waitsFor: "never" } });
  const pendingRun = await pending.start([agent("a"), agent("b", { after: ["a"] })]);
  await until(pending.calls, (all) => all.some(({ key }) => key === "a#0"));
  const patch = pending.file("patch.json", { nodes: { b: { goal: "Do b another way." } } });
  const pendingAmend = await pending.ok("amend", pendingRun, "--patch", patch);
  assert.deepEqual([pendingAmend.changed, pendingAmend.changedFields, pendingAmend.keepRunning, pendingAmend.again],
    [["b"], [{ step: "b", fields: ["goal"] }], ["a"], []]);
  await pending.ok("stop", pendingRun);
  await pending.weef("wait", pendingRun);

  const done = box({ "a#0": { says: { ok: true } }, "b#0": { says: { ok: true } }, "side#0": { says: {}, waitsFor: "never" }, "*": { says: { ok: true } } });
  const file = done.graph([
    agent("a"),
    agent("b", { after: ["a"] }),
    agent("side"),
    agent("c", { after: ["b", "side"] }),
  ]);
  const { run } = await done.ok("run", file);
  await until(() => done.ok("status", run), ({ steps }) => steps.b.state === "done" && steps.side.state === "running");
  const edit = done.file("edit.json", { name: "box", nodes: [
    agent("a"),
    agent("b", { after: ["a"], goal: "Do b another way." }),
    agent("side"),
    agent("c", { after: ["b", "side"] }),
  ] });
  const diff = await done.ok("diff", run, "--graph", edit);
  assert.deepEqual([diff.changed, diff.changedFields, diff.keepRunning, diff.invalidated, diff.again, diff.affected],
    [["b"], [{ step: "b", fields: ["goal"] }], ["side"], [{ step: "b", status: "done" }], ["b"], ["b", "c"]]);
  const amend = await done.ok("amend", run, "--graph", edit);
  assert.deepEqual([amend.changed, amend.changedFields, amend.keepRunning, amend.invalidated, amend.again, amend.affected],
    [["b"], [{ step: "b", fields: ["goal"] }], ["side"], [{ step: "b", status: "done" }], ["b"], ["b", "c"]]);
  await done.ok("stop", run);
  await done.weef("wait", run);
});

test("an amendment takes a stopped run up beside a dirty repository of a step that waits on its gate", async () => {
  const at = box({ "*": { says: { ok: true } } }, { harnesses: { talker: { module: join(import.meta.dirname, "support/talker-adapter.ts") } } });
  const repo = join(at.home, "repo");
  mkdirSync(repo, { recursive: true });
  const file = at.file("graph.json", { name: "resume", nodes: [
    { id: "g", type: "gate", question: "Open?" },
    agent("fix", { after: ["g"], repo }),
  ] });
  const { run } = await at.ok("run", file);
  assert.equal((await at.ok("wait", run)).status, "held");
  await at.ok("stop", run);
  assert.equal((await at.weef("wait", run)).out.status, "stopped");
  writeFileSync(join(repo, "dirty"), "");
  const diff = await at.ok("diff", run, "--graph", file);
  assert.deepEqual(diff.pending, ["g", "fix"]);
  const amend = await at.ok("amend", run, "--graph", file);
  assert.deepEqual(amend.pending, ["g", "fix"]);
  assert.equal((await at.ok("status", run)).status, "held");
  await at.ok("stop", run);
  await at.weef("wait", run);
});

test("an edited step behind a failure is named as one without a result, and nothing says that it runs", async () => {
  const at = box({ "b#0": { says: { ok: true }, waitsFor: "open" }, "*": { says: { ok: true }, waitsFor: "open" } });
  const { run } = await at.ok("run", at.graph([agent("a"), agent("after_a", { after: ["a"] }), agent("b"), agent("after_b", { after: ["b"] })]));
  await until(at.calls, (all) => all.length === 2);
  await at.ok("kill", run, "after_a");
  await at.ok("kill", run, "a");
  await at.ok("stop", run);
  assert.equal((await at.weef("wait", run)).out.status, "stopped");
  const patch = at.file("edit.json", { nodes: { after_a: { goal: "Try this differently." } } });
  const diff = await at.ok("diff", run, "--patch", patch);
  at.file("open.go", {});
  const amend = await at.ok("amend", run, "--patch", patch);
  for (const said of [diff, amend]) assert.deepEqual([said.again, said.changed, said.pending], [["after_a"], ["after_a"], ["after_a", "b", "after_b"]]);
  const ended = await at.weef("wait", run);
  assert.deepEqual([ended.out.why, ended.out.steps.after_a], ["blocked by failed a", { state: "pending", waitsFor: ["a"] }]);
  assert.deepEqual(at.calls().map(({ key }) => key).filter((key) => key.includes("@1")).sort(), ["after_b#0@1", "b#0@1"]);
});

test("diff and amend name pending steps behind a changed one as affected, not again", async () => {
  const at = box({ "*": { says: {}, waitsFor: "never" } });
  const run = await at.start([agent("a"), agent("b", { after: ["a"] })]);
  await until(at.calls, (all) => all.some(({ key }) => key === "a#0"));
  const next = at.file("next.json", { name: "box", nodes: [agent("a", { goal: "Do a another way." }), agent("b", { after: ["a"] })] });
  const diff = await at.ok("diff", run, "--graph", next);
  assert.deepEqual([diff.changed, diff.again, diff.affected], [["a"], ["a"], ["a", "b"]]);
  const amend = await at.ok("amend", run, "--graph", next);
  assert.deepEqual([amend.changed, amend.again, amend.affected], [["a"], ["a"], ["a", "b"]]);
  await at.ok("stop", run);
  await at.weef("wait", run);

  const pending = box({ "*": { says: {}, waitsFor: "never" } });
  const pendingRun = await pending.start([agent("a"), agent("b", { after: ["a"] }), agent("c", { after: ["b"] })]);
  await until(pending.calls, (all) => all.some(({ key }) => key === "a#0"));
  const patch = pending.file("patch.json", { nodes: { b: { goal: "Do b another way." } } });
  const pendingDiff = await pending.ok("diff", pendingRun, "--patch", patch);
  assert.deepEqual([pendingDiff.changed, pendingDiff.again, pendingDiff.affected], [["b"], [], ["b", "c"]]);
  const pendingAmend = await pending.ok("amend", pendingRun, "--patch", patch);
  assert.deepEqual([pendingAmend.changed, pendingAmend.again, pendingAmend.affected], [["b"], [], ["b", "c"]]);
  await pending.ok("stop", pendingRun);
  await pending.weef("wait", pendingRun);
});

test("diff and amend name the running step they end", async () => {
  const at = box({ "*": { says: {}, waitsFor: "never" } });
  const run = await at.start([agent("a"), agent("b", { after: ["a"] })]);
  await until(at.calls, (all) => all.some(({ key }) => key === "a#0"));
  const next = at.file("next.json", { name: "box", nodes: [agent("a", { goal: "Do a another way." }), agent("b", { after: ["a"] })] });
  const diff = await at.ok("diff", run, "--graph", next);
  assert.deepEqual(diff.ended, [{ step: "a" }]);
  const amend = await at.ok("amend", run, "--graph", next);
  assert.deepEqual(amend.ended, [{ step: "a" }]);
  await at.ok("stop", run);
  await at.weef("wait", run);
});

test("a queued step is neither named as running nor as ended", async () => {
  const at = box({ "*": { says: {}, waitsFor: "never" } }, { seats: 1 });
  const busy = await at.start([agent("busy")]);
  await until(at.calls, (all) => all.length === 1);
  const run = await at.start([agent("queued"), agent("pending", { after: ["queued"] })]);
  const queuedOf = (seen: any): any => (seen.view.steps as readonly any[]).find(({ id }) => id === "queued");
  await until(() => at.ok("status", run, "--detail"), (seen) => queuedOf(seen)?.waitsForSeatSinceMs !== undefined);
  const pendingPatch = at.file("pending.json", { nodes: { pending: { goal: "New goal." } } });
  const pending = await at.ok("amend", run, "--patch", pendingPatch);
  assert.deepEqual([pending.changed, pending.keepRunning, pending.ended], [["pending"], undefined, undefined]);
  const queuedPatch = at.file("queued.json", { nodes: { queued: { goal: "Start differently." } } });
  const queued = await at.ok("amend", run, "--patch", queuedPatch);
  assert.deepEqual([queued.changed, queued.again, queued.keepRunning, queued.ended], [["queued"], ["queued"], undefined, undefined]);
  const seen = await at.ok("status", run, "--detail");
  assert.equal(queuedOf(seen)?.state, "pending");
  assert.notEqual(queuedOf(seen)?.waitsForSeatSinceMs, undefined);
  const stopped = await at.ok("stop", run);
  assert.equal(stopped.ended, undefined);
  assert.equal((await at.weef("wait", run)).out.status, "stopped");
  assert.deepEqual(at.calls().map(({ key }) => key), ["busy#0"]);
  await at.ok("stop", busy);
  await at.weef("wait", busy);
});

test("a saved answer is read before the run-over refusal and used after a stopped amendment", async () => {
  const at = box({ "a#0": { says: { ok: true }, waitsFor: "open" }, "*": { says: { ok: true } } });
  const file = at.graph([
    agent("a"),
    { id: "g", type: "gate", question: "Go?", options: ["yes", "no"], after: ["a"] },
    agent("b", { after: ["g"] }),
  ]);
  const { run } = await at.ok("run", file);
  await until(at.calls, (all) => all.length === 1);
  const saved = await at.ok("release", run, "g", "yes: in advance");
  assert.deepEqual([saved.gate, saved.answer], ["g", "yes: in advance"]);
  await at.ok("stop", run);
  assert.equal((await at.weef("wait", run)).out.status, "stopped");
  const before = await at.weef("release", run, "g", "no");
  assert.deepEqual([before.code, before.out.refused, before.out.why], [3, "duplicate", "gate 'g' was already answered: 'yes: in advance'"]);
  at.file("open.go", {});
  await at.ok("amend", run, "--graph", file);
  assert.equal((await at.ok("wait", run)).status, "done");
  const after = await at.weef("release", run, "g", "no");
  assert.deepEqual([after.code, after.out.refused, after.out.why], [3, "duplicate", "gate 'g' was already answered: 'yes: in advance'"]);
});

test("an answer to a stopped gate says to amend or re-run", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const run = await at.start([
    agent("a"),
    { id: "g", type: "gate", question: "Go?", options: ["yes", "no"], after: ["a"] },
    agent("b", { after: ["g"] }),
  ]);
  assert.equal((await at.ok("wait", run)).status, "held");
  await at.ok("stop", run);
  assert.equal((await at.weef("wait", run)).out.status, "stopped");
  const late = await at.weef("release", run, "g", "yes");
  assert.equal(late.code, 3);
  assert.equal(late.out.refused, "stopped");
  assert.match(late.out.why, /amend or re-run to continue/u);
});

test("an amendment refused for a collateral result names both results and which needs consent", async () => {
  const at = box({ "side#0": { says: {}, waitsFor: "never" }, "*": { says: { ok: true } } });
  const file = at.graph([
    agent("a"),
    agent("b", { after: ["a"] }),
    agent("side"),
    agent("c", { after: ["b", "side"] }),
  ]);
  const { run } = await at.ok("run", file);
  await until(() => at.ok("status", run), ({ steps }) => steps.b.state === "done" && steps.side.state === "running");
  const patch = at.file("edit.json", { nodes: { a: { goal: "Do a, again." } } });
  const refused = await at.weef("amend", run, "--patch", patch);
  assert.equal(refused.code, 3);
  assert.equal(refused.out.refused, "would_discard");
  assert.deepEqual(refused.out.steps, ["b"]);
  assert.deepEqual([...refused.out.invalidated].sort((one: any, other: any) => String(one.step).localeCompare(String(other.step))),
    [{ step: "a", status: "done" }, { step: "b", status: "done" }]);
  assert.deepEqual(refused.out.changed, ["a"]);
  assert.equal(refused.out.why, "finished steps that nobody edited would run again: 'b' (done); accept them to go on");
  const seen = await at.ok("status", run);
  assert.deepEqual([seen.steps.a.state, seen.steps.b.state, seen.steps.side.state], ["done", "done", "running"]);
  await at.ok("stop", run);
  await at.weef("wait", run);
});

test("retry on a run with two open gates names both and what moves them", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const run = await at.start([
    { id: "g", type: "gate", question: "First?", options: ["yes", "no"] },
    { id: "h", type: "gate", question: "Second?", options: ["yes", "no"] },
    agent("after_g", { after: ["g"] }),
    agent("after_h", { after: ["h"] }),
  ]);
  assert.equal((await at.ok("wait", run)).status, "held");
  const retried = await at.weef("retry", run);
  assert.deepEqual([retried.code, retried.out.refused, retried.out.why],
    [3, "held", "the run waits for an answer at gates 'g', 'h': release them to go on"]);
  await at.ok("stop", run);
  await at.weef("wait", run);
});

test("an old run whose stored receipts have the old form keeps them through a write and reopen", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const run = await at.start([
    { id: "g", type: "gate", question: "First?", options: ["yes", "no"] },
    { id: "h", type: "gate", question: "Second?", options: ["yes", "no"] },
  ]);
  assert.equal((await at.ok("wait", run)).status, "held");
  await at.ok("release", run, "g", "yes");
  await until(() => driversOf(run), (all) => all.length === 0);
  const dbw = new DatabaseSync(join(at.home, "runs", run, "run.sqlite"), { timeout: 10_000 });
  const document = JSON.parse(String(dbw.prepare("SELECT document FROM run").get()?.["document"])) as { receipts?: Record<string, unknown> };
  const receipts = document.receipts ?? {};
  const oldId = Object.keys(receipts)[0] ?? assert.fail("no stored receipt");
  const old = { again: [], ended: ["g#0"] };
  receipts[oldId] = old;
  document.receipts = receipts;
  dbw.prepare("UPDATE run SET document = ?").run(JSON.stringify(document));
  dbw.close();
  await at.ok("release", run, "h", "yes");
  assert.equal((await at.ok("wait", run)).status, "done");
  const db = new DatabaseSync(join(at.home, "runs", run, "run.sqlite"), { timeout: 10_000 });
  const saved = JSON.parse(String(db.prepare("SELECT document FROM run").get()?.["document"])) as { receipts?: Record<string, unknown> };
  db.close();
  assert.deepEqual(saved.receipts?.[oldId], old);
  assert.equal(Object.keys(saved.receipts ?? {}).length, 2);
  assert.equal((await at.ok("status", run)).status, "done");
});
