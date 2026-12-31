import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { rng, type Rng } from "../../core/test/support/gen.ts";
import { agent, box, CLI, client, driversOf, lives, until } from "./support/box.ts";
import { environOf, rssKb } from "./support/procs.ts";

test("a step that gets no seat within its timeout fails as seat_wait, and a run that waits for a seat can be stopped", async () => {
  const at = box({ "a#0": { says: {}, holds: true } }, { seats: 1 });
  const first = await at.start([agent("a")]);
  await until(at.calls, (all) => all.length === 1);
  const second = await at.start([agent("b", { timeout: 1 })]);
  const third = await at.start([agent("c")]);
  await until(() => at.weef("status", third, "--detail"), ({ out }) => out.view.steps[0]?.waitsForSeatSinceMs !== undefined);
  const { code, out } = await at.weef("wait", second);
  assert.deepEqual([code, out.status, out.steps.b.state, out.steps.b.errorClass], [1, "failed", "failed", "seat_wait"]);
  assert.match(out.steps.b.error, /no seat was free for it within 1s, so it was not asked/u);
  assert.equal((await at.weef("stop", third)).code, 0);
  assert.equal((await at.weef("wait", third)).out.status, "stopped");
  assert.deepEqual(at.calls().map(({ key }) => key), ["a#0"]);
  await at.ok("stop", first);
});

test("agents start no closer together than the pace, whatever run they are of", async () => {
  const at = box({ "*": { says: { ok: true } } }, { paceS: 1 });
  const runs = [await at.start([agent("a"), agent("b")]), await at.start([agent("c"), agent("d")])];
  for (const run of runs) assert.equal((await at.ok("wait", run)).status, "done");
  const began = runs.flatMap((run) => readdirSync(join(at.home, "runs", run, "rounds"))
    .map((name) => statSync(join(at.home, "runs", run, "rounds", name, "pid")).mtimeMs)).sort((one, other) => one - other);
  assert.equal(began.length, 4);
  // There are 3 s between the first and the last, less what the first may take longer to come up.
  assert.ok((began[3] ?? 0) - (began[0] ?? 0) > 1500, `all four within ${String((began[3] ?? 0) - (began[0] ?? 0))} ms`);
});

test("a run that an agent starts uses the seat of that agent, and no more than that one", async () => {
  const at = box({ "a#0": { says: { ok: true }, holds: true }, "b#0": { says: { ok: true }, waitsFor: "b" }, "c#0": { says: { ok: true } } }, { seats: 1 });
  const outer = await at.start([agent("a")]);
  await until(at.calls, (all) => all.length === 1);
  const pid = at.calls()[0]?.pid ?? 0;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(environOf(pid))) if (/^WEEF_(RUN|SEAT)$/u.test(key)) env[key] = value;
  assert.equal(env["WEEF_SEAT"], `${join(at.home, "runs", outer)} a#0`);
  const child = await at.weefAs(env, "run", at.graph([agent("b"), agent("c")]));
  assert.equal(child.code, 0, child.stderr);
  const inner = String((await at.ok("status", String(child.out.run))).run);
  const seen = await until(() => at.ok("status", inner, "--detail"), ({ view }) => view.steps.some((step: { id: string; state: string }) => step.id === "b" && step.state === "running"));
  assert.deepEqual(seen.view.steps.filter((step: { id: string }) => step.id === "c").map((step: { state: string }) => step.state), ["pending"], "two agents had the one lent seat");
  writeFileSync(join(at.home, "b.go"), "");
  assert.equal((await at.ok("wait", inner)).status, "done");
  assert.deepEqual(at.calls().map(({ key }) => key), ["a#0", "b#0", "c#0"]);
  await at.ok("stop", outer);
});

test("a run that an agent starts is one run deeper, and no run is more than three deep", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const file = at.graph([agent("a")]);
  let depth = String((await at.ok("run", file)).run);
  for (let nth = 2; nth <= 3; nth += 1) {
    const made = await at.weefAs({ WEEF_RUN: depth }, "run", file);
    assert.equal(made.code, 0, made.stderr);
    depth = String(made.out.run);
    assert.equal((await at.ok("status", depth, "--detail")).about.depth, nth);
    await at.ok("wait", depth);
  }
  const fourth = await at.weefAs({ WEEF_RUN: depth }, "run", file);
  assert.deepEqual([fourth.code, fourth.out.refused.errorType], [2, "too_deep"]);
  assert.match(fourth.out.refused.error, /would be 4 runs deep, started from .*, and 3 is the most/u);
  assert.equal(at.runs().length, 3);
});

for (const { by, step } of [
  { by: "the command of a step", step: (argv: readonly string[]) => ({ id: "x", type: "exec", argv, env: ["WEEF_HOME", "WEEF_STANDIN", "WEEF_MAX_DEPTH"] }) },
  { by: "the check of a gate", step: (argv: readonly string[]) => ({ id: "x", type: "gate", wait: { timeout_s: 30, until_argv: argv } }) },
]) {
  test(`a run that ${by} starts is one run deeper than the run it is of`, async () => {
    const at = box({ "*": { says: { ok: true } } });
    const top = String((await at.ok("run", at.graph([agent("a")]))).run);
    await at.ok("wait", top);
    const [inner, said] = [at.file("inner.json", { name: "inner", nodes: [agent("a")] }), join(at.home, "said")];
    const file = at.graph([step(["/bin/sh", "-c", `'${process.execPath}' '${CLI}' run '${inner}' > '${said}' || true`])]);
    // An agent of the top run starts the second one, and two is the most.
    const from = { WEEF_RUN: top, WEEF_MAX_DEPTH: "2" };
    const asked = await at.weefAs(from, "run", file);
    const { code, out: { run }, stderr } = await at.weefAs(from, "run", file, "--approve", asked.out.refused.commands[0].approve);
    assert.equal(code, 0, stderr);
    assert.equal((await at.ok("status", run, "--detail")).about.depth, 2);
    assert.equal((await at.ok("wait", run)).status, "done");
    const third = JSON.parse(readFileSync(said, "utf8")) as { readonly run?: string; readonly refused?: { readonly errorType: string } };
    const depth = third.run === undefined ? undefined : (await at.ok("status", third.run, "--detail")).about.depth;
    assert.deepEqual([third.refused?.errorType, depth], ["too_deep", undefined], "a third run was started, and says it is that deep");
  });
}

test("`retry --whole` consolidates the new answers of a fan-out, and keeps nothing that was made of the old ones", async () => {
  const no = { says: { node_outcome: "failure" }, waitsFor: "go" };
  const at = box({ "fan#0": { says: { v: "old-0" } }, "fan#1": no, "fan#2": no, "*": { says: { ok: true } } });
  const run = await at.start([
    agent("fan", { fanout: { goal: "do {item}", items: ["p", "q", "r"], quorum_mode: "all" } }),
    agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: 1 } }),
  ]);
  const folds = () => at.calls().filter(({ key }) => key.startsWith("fold"));
  await until(folds, ({ length }) => length === 1);
  at.file("go.go", "");
  assert.equal((await at.weef("wait", run)).out.status, "failed");
  assert.match(folds()[0]?.prompt ?? "", /old-0/u);

  at.file("script.json", { "fan#0@1": { says: { v: "new-0" } }, "fan#1@1": { says: { v: "new-1" } }, "fan#2@1": { says: { v: "new-2" } }, "*": { says: { ok: true } } });
  await at.ok("retry", run, "--whole");
  assert.equal((await at.ok("wait", run)).status, "done");
  const asked = folds().slice(1).map(({ prompt }) => prompt).join("\n");
  assert.deepEqual(["new-0", "new-1", "new-2"].filter((answer) => asked.includes(answer)), ["new-0", "new-1", "new-2"], "the answers that the consolidate step was given after the retry");
});

test("a run that its budget stopped ends as partial, and the step that never started says budget_exhausted", async () => {
  const at = box({ "one#0": { says: { n: 1 }, spends: 900 } });
  const file = at.graph([agent("one"), agent("two", { after: ["one"] })], { budget: { tokens: 500 } });
  const made = await at.ok("run", file);
  const { code, out } = await at.weef("wait", made.run);
  assert.deepEqual([code, out.status, out.why, out.steps.one.state], [0, "partial", "budget_exhausted", "done"]);
  assert.deepEqual([out.steps.two.state, out.steps.two.errorClass], ["failed", "budget_exhausted"]);
  assert.deepEqual((await at.ok("status", made.run, "--detail")).view.steps.map((step: { id: string; spend?: number }) => [step.id, step.spend]), [["one", 900], ["two", undefined]]);
  assert.deepEqual(at.calls().map(({ key }) => key), ["one#0"]);
});

test("a run is as wide as its graph asks for and the machine has seats, and one that asks for nothing is not", async () => {
  const wide = box({ "*": { says: { ok: true }, waitsFor: "go" } }, { seats: 10 });
  const items = Array.from({ length: 12 }, (_, nth) => `i${String(nth)}`);
  const file = wide.graph([{ id: "fan", type: "agent", goal: "do {item}", fanout: { items, quorum_mode: "all" } }], { concurrency: 12 });
  const { run, warnings } = await wide.ok("run", file);
  assert.deepEqual(warnings, ["graph: concurrency: 12 agents at once are asked for, and 10 is the most here"]);
  assert.deepEqual((await wide.ok("validate", file)).warnings, warnings);
  await until(wide.calls, ({ length }) => length === 10);
  writeFileSync(join(wide.home, "go.go"), "");
  const { status, steps } = await wide.ok("wait", run);
  assert.deepEqual([status, steps.fan.state, wide.calls().length], ["done", "done", 12]);

  /** How many of six agents are at work, and how many wait for a seat, in a run that asks for no width. */
  const quiet = async (seats: number, working: number, waiting: number): Promise<void> => {
    const at = box({ "*": { says: { ok: true }, waitsFor: "go" } }, { seats });
    const started = await at.start(["a", "b", "c", "d", "e", "f"].map((id) => agent(id)));
    const count = ({ view }: { readonly view: { readonly steps: readonly { readonly state: string; readonly waitsForSeatSinceMs?: number }[] } }): readonly number[] => {
      const seatless = view.steps.filter(({ waitsForSeatSinceMs: since }) => since !== undefined).length;
      return [view.steps.filter(({ state }) => state === "running").length, seatless];
    };
    await until(async () => count(await at.ok("status", started, "--detail")), (now) => now.join() === [working, waiting].join());
    await until(at.calls, ({ length }) => length === working);
    writeFileSync(join(at.home, "go.go"), "");
    await at.ok("wait", started);
  };
  await quiet(10, 4, 0);
  // With few seats it is no narrower than that: its agents wait for them.
  await quiet(1, 1, 3);
});

test("what the door warns of comes back in the warnings of a run, and the run goes on", async () => {
  const at = box({ "*": { says: { n: 1 } } });
  const { run, warnings } = await at.ok("run", at.graph([{ id: "fan", type: "agent", goal: "do {item}", fanout: { items: ["a", "b", "c"], quorum: 1 } }]));
  assert.match((warnings as readonly string[]).join("\n"), /fanout\.quorum 1 is below the 3 literal items/u);
  assert.equal((await at.ok("wait", run)).status, "done");
});

test("a graph file that is too large, or no JSON, is refused in the words of core, and nothing starts", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const big = join(at.home, "big.json");
  writeFileSync(big, " ".repeat(1_048_577));
  const over = await at.weef("run", big);
  assert.deepEqual([over.code, over.out.refused.errorType, over.out.refused.error], [2, "graph_unreadable", `the graph file ${big} exceeds 1048576 bytes`]);
  const broken = join(at.home, "broken.json");
  writeFileSync(broken, "{");
  const junk = await at.weef("run", broken);
  assert.deepEqual([junk.code, junk.out.refused.errorType], [2, "graph_unreadable"]);
  assert.match(junk.out.refused.error, new RegExp(`${broken.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} is not valid JSON: `, "u"));
  assert.deepEqual([at.runs(), at.calls()], [[], []]);
});

test("a gate takes no answer that is not one of its options, and no second answer", async () => {
  const at = box({ "*": { says: {} } });
  const run = await at.start([
    { id: "ask", type: "gate", question: "First?", options: ["yes", "no"] },
    { id: "later", type: "gate", question: "Second?", options: ["yes", "no"], after: ["ask"] },
    agent("a", { after: ["later"] }),
  ]);
  assert.deepEqual((await at.ok("wait", run)).questions?.map(({ gate }: { gate: string }) => gate), ["ask"]);
  const wrong = await at.weef("release", run, "later", "perhaps");
  assert.deepEqual([wrong.code, wrong.out.refused, wrong.out.options], [3, "not_an_option", ["yes", "no"]]);
  assert.match(wrong.out.why, /'perhaps' is not one of gate 'later' options \['yes', 'no'\]/u);
  assert.equal((await at.weef("release", run, "later", "yes")).code, 0);
  const twice = await at.weef("release", run, "later", "no");
  assert.deepEqual([twice.code, twice.out.refused, twice.out.why], [3, "duplicate", "gate 'later' was already answered: 'yes'"]);
  assert.deepEqual(await at.ok("release", run, "ask", "yes"), { gate: "ask", answer: "yes", goesOn: true, revision: 0 });
  assert.equal((await at.ok("wait", run)).status, "done");
});

test("a command that lost its yes, or a variable, is not started when another driver takes the run up, and its step says so", async () => {
  const at = box({});
  const file = at.graph([
    { id: "ok", type: "gate", question: "go?", options: ["yes", "no"] },
    { id: "own", type: "exec", argv: ["/bin/sh", "-c", "echo $WEEF_TEST_OWN > own"], after: ["ok"], env: ["WEEF_TEST_OWN"] },
    { id: "lost", type: "exec", argv: ["/bin/sh", "-c", "echo ran > lost"], after: ["ok"] },
  ]);
  const own = { WEEF_TEST_OWN: "x" };
  const asked = (await at.weefAs(own, "run", file)).out.refused.commands as readonly { readonly approve: string; readonly steps: readonly string[] }[];
  const idOf = (step: string): string => asked.find(({ steps }) => steps[0] === step)?.approve ?? "";
  const { out: { run } } = await at.weefAs(own, "run", file, "--approve", asked.map(({ approve }) => approve).join(","));
  await until(async () => (await at.ok("status", run)).status, (status) => status === "held");
  // The first driver has the variable, and would take the answer while it is there.
  await until(() => driversOf(run), ({ length }) => length === 0);
  const db = new DatabaseSync(join(at.home, "runs", run, "run.sqlite"), { timeout: 10_000 });
  db.prepare("DELETE FROM allowed WHERE id = ?").run(idOf("lost"));
  db.close();
  // The driver that this answer starts has no WEEF_TEST_OWN, and the run no longer knows the command of `lost`.
  assert.equal((await at.weef("release", run, "ok", "yes")).code, 0);
  const { code, out } = await at.weef("wait", run);
  assert.equal(code, 1);
  assert.deepEqual([out.steps.own.errorClass, out.steps.lost.errorClass], ["precondition", "precondition"]);
  assert.match(out.steps.own.error, /is to get WEEF_TEST_OWN, which is not set where the run is driven\. Nothing was run/u);
  assert.match(out.steps.lost.error, /nobody has allowed this command of the run: .*echo ran > lost.*Nothing was run/u);
  assert.deepEqual(readdirSync(join(at.home, "runs", run, "run")).filter((name) => ["own", "lost"].includes(name)), []);
  const again = await at.weefAs(own, "amend", run, "--graph", file);
  assert.deepEqual([again.code, again.out.refused.errorType, again.out.refused.commands.map(({ steps }: { steps: readonly string[] }) => steps)], [2, "exec_approval_required", [["lost"]]]);
  assert.equal((await at.weefAs(own, "amend", run, "--graph", file, "--approve", idOf("lost"))).code, 0);
  assert.equal((await at.weefAs(own, "retry", run)).code, 0);
  assert.equal((await at.weefAs(own, "wait", run)).out.status, "done");
  assert.deepEqual(readdirSync(join(at.home, "runs", run, "run")).filter((name) => ["own", "lost"].includes(name)).sort(), ["lost", "own"]);
});

test("an amendment asks for a yes to the commands that are new to its run, and is refused without one", async () => {
  const at = box({});
  const nodes = [
    { id: "ok", type: "gate", question: "go?", options: ["yes", "no"] },
    { id: "one", type: "exec", argv: ["/bin/sh", "-c", "echo one >> one"], after: ["ok"] },
  ];
  const first = (await at.weef("run", at.graph(nodes))).out.refused.commands[0]?.approve as string;
  const { run } = await at.ok("run", at.graph(nodes), "--approve", first);
  assert.equal((await at.ok("wait", run)).status, "held");
  const next = at.file("next.json", { name: "box", nodes: [...nodes, { id: "two", type: "exec", argv: ["/bin/sh", "-c", "echo two >> two"], after: ["one"] }] });
  assert.equal((await at.ok("diff", run, "--graph", next)).again.length, 0, "diff asks for nothing");
  const no = await at.weef("amend", run, "--graph", next);
  assert.deepEqual([no.code, no.out.refused.errorType, no.out.refused.commands.map(({ steps }: { steps: readonly string[] }) => steps)], [2, "exec_approval_required", [["two"]]]);
  assert.equal((await at.ok("wait", run)).status, "held", "the run went on without the yes");
  assert.equal((await at.weef("amend", run, "--graph", next, "--approve", no.out.refused.commands[0].approve)).code, 0);
  await at.ok("release", run, "ok", "yes");
  assert.equal((await at.ok("wait", run)).status, "done");
  assert.deepEqual(readdirSync(join(at.home, "runs", run, "run")).filter((name) => ["one", "two"].includes(name)).sort(), ["one", "two"]);
});

test("another graph for a run gets the values that the run was started with", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const run = await at.start([agent("a", { goal: "Report on {run.TOPIC}." })], "--values", '{"TOPIC":"rain"}');
  await at.ok("wait", run);
  assert.match(at.calls()[0]?.prompt ?? "", /Report on rain\./u);
  const next = at.file("next.json", { name: "box", nodes: [agent("a", { goal: "Report on {run.TOPIC}." }), agent("b", { after: ["a"], goal: "Again on {run.TOPIC}." })] });
  assert.equal((await at.ok("diff", run, "--graph", next)).again.length, 0);
  assert.equal((await at.ok("amend", run, "--graph", next)).again.length, 0);
  assert.equal((await at.ok("wait", run)).status, "done");
  assert.match(at.calls().find(({ key }) => key.startsWith("b#"))?.prompt ?? "", /Again on rain\./u);
  const unknown = at.file("unknown.json", { name: "box", nodes: [agent("a", { goal: "Report on {run.WHO}." })] });
  const no = await at.weef("amend", run, "--graph", unknown);
  assert.deepEqual([no.code, no.out.refused.errorType], [2, "amend_value_missing"]);
  assert.match(no.out.refused.error, /the graph uses \{run\.WHO\}, and the run was started without a value for that/u);
});

test("of a command's much output both ends are kept, with the number of bytes that are left out", async () => {
  const at = box({});
  const file = at.graph([{ id: "a", type: "exec", argv: ["/bin/sh", "-c", "echo first; yes | head -c 200000; echo last"] }]);
  const { approve } = (await at.weef("run", file)).out.refused.commands[0];
  const { run } = await at.ok("run", file, "--approve", approve);
  assert.equal((await at.ok("wait", run)).status, "done");
  const record = JSON.parse(readFileSync(join(at.home, "runs", run, "run", "nodes", "a.json"), "utf8")) as { readonly stdout: string; readonly stdout_bytes: number; readonly truncated: boolean };
  assert.deepEqual([record.stdout_bytes, record.truncated], [200_011, true]);
  assert.match(record.stdout, /^first\ny\n[\s\S]*\n…\[truncated \d+ bytes\]…\n[\s\S]*y\nlast\n$/u);
});

test("a kill ends the command of one step with all that it has started while another goes on, and a stop ends that too", async () => {
  const at = box({});
  const works = (id: string): object => ({ id, type: "exec", argv: ["/bin/sh", "-c", `sleep 1000 & echo $$ $! > ${id}; wait`] });
  const file = at.graph([works("a"), works("b"), { id: "c", type: "echo", output: {}, after: ["b"] }]);
  const ids = (await at.weef("run", file)).out.refused.commands.map(({ approve }: { approve: string }) => approve).join(",");
  const { run } = await at.ok("run", file, "--approve", ids);
  const pidsOf = async (id: string): Promise<readonly number[]> => {
    const wrote = join(at.home, "runs", run, "run", id);
    return (await until(() => existsSync(wrote) ? readFileSync(wrote, "utf8") : "", (text) => text.endsWith("\n"))).trim().split(" ").map(Number);
  };
  const [ofA, ofB] = [await pidsOf("a"), await pidsOf("b")];
  await at.ok("kill", run, "a");
  await until(() => ofA.some(lives), (is) => !is);
  const { steps } = await until(() => at.ok("status", run), (now) => now.steps.a.state === "failed");
  assert.deepEqual([steps.b.state, steps.c.state, ofB.map(lives)], ["running", "pending", [true, true]]);
  await at.ok("stop", run);
  assert.equal((await at.weef("wait", run)).out.status, "stopped");
  assert.deepEqual(ofB.map(lives), [false, false]);
});

test("wait and status print the answer of the graph's result step, with the file it is in", async () => {
  const at = box({ "a#0": { says: { translation: "Un graphe." } } });
  const { run } = await at.ok("run", at.graph([agent("a")], { result: "a" }));
  const id = String(run);
  const file = join(at.home, "runs", id, "run", "nodes", "a.json");
  const waited = await at.ok("wait", id);
  assert.deepEqual(waited.result, { step: "a", output: { translation: "Un graphe." }, file });
  assert.deepEqual((await at.ok("status", id)).result, waited.result);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).output, { translation: "Un graphe." });
});

test("a run whose result step was skipped has no result, and its steps say so", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const { run } = await at.ok("run", at.graph([
    { id: "ask", type: "gate", question: "go?", options: ["yes", "no"] },
    agent("a", { after: ["ask"], when: "out.ask.answer == 'yes'", skip_ok: true }),
  ], { result: "a" }));
  const id = String(run);
  await at.ok("wait", id);
  await at.ok("release", id, "ask", "no");
  const { status, steps, result } = await at.ok("wait", id);
  assert.deepEqual([status, steps.a.state, result], ["done", "skipped", undefined]);
  assert.equal((await at.ok("status", id)).result, undefined);
});

test("a run whose result step failed has no result, though its refused answer is in its file", async () => {
  const at = box({ "*": { says: { note: "no code here" } } });
  const { run } = await at.ok("run", at.graph([agent("a", { schema: { type: "object", required: ["code"] } })], { result: "a" }));
  const id = String(run);
  const { out } = await at.weef("wait", id);
  assert.deepEqual([out.status, out.steps.a.state, out.result], ["failed", "failed", undefined]);
  const [a] = (await at.ok("status", id, "--detail")).view.steps;
  assert.deepEqual([a.state, a.output], ["failed", { note: "no code here" }]);
});

test("an answer whose JSON is over 4000 characters comes as its first 4000 without half a character, with the file", async () => {
  // The JSON opens with 9 characters of its own, so the cut falls into the face.
  const long = `${"x".repeat(3990)}\u{1F600}${"x".repeat(1000)}`;
  const at = box({ "a#0": { says: { text: long } } });
  const { run } = await at.ok("run", at.graph([agent("a")], { result: "a" }));
  const id = String(run);
  const { result } = await at.ok("wait", id);
  assert.equal(result.step, "a");
  assert.equal(result.output, undefined);
  assert.equal(result.outputHead, `{"text":"${"x".repeat(3990)}`);
  assert.equal(result.file, join(at.home, "runs", id, "run", "nodes", "a.json"));
});

test("--detail shows what each step answered while a gate is open", async () => {
  const at = box({ "a#0": { says: { sentence: "One sentence." } } });
  const run = await at.start([
    agent("a"),
    { id: "ask", type: "gate", question: "Keep it?", options: ["yes", "no"], after: ["a"] },
  ]);
  const stepOf = (out: any, id: string): any => out.view.steps.find((step: { id: string }) => step.id === id);
  const waited = await at.ok("wait", run, "--detail");
  const a = stepOf(waited, "a");
  const ask = stepOf(waited, "ask");
  const file = join(at.home, "runs", run, "run", "nodes", "a.json");
  assert.deepEqual([a.output, a.file], [{ sentence: "One sentence." }, file]);
  assert.deepEqual(["output" in ask, "outputHead" in ask], [false, false]);
  const status = stepOf(await at.ok("status", run, "--detail"), "a");
  assert.deepEqual([status.output, status.file], [a.output, file]);
});

test("--detail omits about.values and about.seed from the reply, and keeps them in the store", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const value = "ZZTEST-VALUE-NOT-IN-A-REPLY";
  const seeded = "ZZTEST-SEED-NOT-IN-A-REPLY";
  const withValues = await at.start([agent("a", { goal: "Use {run.TOKEN}." })], "--values", JSON.stringify({ TOKEN: value }));
  const withSeed = await at.start([agent("a")], "--values", JSON.stringify(seeded));
  for (const [run, text] of [[withValues, value], [withSeed, seeded]] as const) {
    await at.ok("wait", run);
    for (const verb of ["status", "wait"] as const) {
      const shown = await at.ok(verb, run, "--detail");
      assert.deepEqual(["values" in shown.about, "seed" in shown.about], [false, false], `${verb} --detail: ${JSON.stringify(shown.about)}`);
      assert.ok(!JSON.stringify(shown).includes(text), `${verb} --detail carries the launch value: ${JSON.stringify(shown)}`);
    }
    const db = new DatabaseSync(join(at.home, "runs", run, "run.sqlite"), { timeout: 10_000 });
    const about = JSON.parse(String(db.prepare("SELECT body FROM about").get()?.["body"])) as { readonly values?: Record<string, string>; readonly seed?: string };
    db.close();
    const kept: unknown = run === withValues ? about.values : about.seed;
    assert.deepEqual(kept, run === withValues ? { TOKEN: value } : seeded, "the store lost what a later graph of the run keeps");
  }
});

test("no detailed reply carries a launch value, whatever characters or length it has, and the store keeps it", async (t) => {
  const ORDINARY = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"];
  const KEY_HEAD = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_"];
  const KEY_TAIL = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_"];
  const UNUSUAL = ["\"", "'", "\\", "/", "\n", "\t", "\r", " ", "@", "#", "$", "%", "^", "&", "*", "(", ")", "-", "_", "=", "+", "[", "]", "|", ";", ":", ",", ".", "<", ">", "?", "~", "`", "!", "é", "漢", "😀", "\u00a0", "\u200b", "\u202e", "\u0301"];
  const MAP_UNUSUAL = [...UNUSUAL, "{", "}"];
  const textOf = (r: Rng, length: number, unusual: readonly string[]): string => {
    const chars = Array.from({ length }, () => r.chance(0.7) ? r.pick(ORDINARY) : r.pick(unusual));
    chars[0] = r.pick(ORDINARY);
    chars[1] = r.pick(unusual);
    for (let at = chars.length - 1; at > 0; at -= 1) {
      const other = r.int(at + 1);
      const held = chars[at] as string;
      chars[at] = chars[other] as string;
      chars[other] = held;
    }
    return chars.join("");
  };
  const keyOf = (r: Rng, used: ReadonlySet<string>): string => {
    for (;;) {
      const key = `${r.pick(KEY_HEAD)}${Array.from({ length: r.int(6) + 3 }, () => r.pick(KEY_TAIL)).join("")}`;
      if (!used.has(key)) return key;
    }
  };
  const textsOf = (value: unknown): readonly string[] =>
    typeof value === "string" ? [value]
      : Array.isArray(value) ? value.flatMap(textsOf)
        : value !== null && typeof value === "object" ? Object.entries(value).flatMap(([key, item]) => [key, ...textsOf(item)])
          : [];
  const assertNoLeak = (where: string, value: unknown, values: readonly string[]): void => {
    const raw = JSON.stringify(value);
    const parts = textsOf(value);
    for (const one of values) {
      assert.ok(!raw.includes(one) && !parts.some((part) => part.includes(one)), `${where} carries a launch value`);
    }
  };
  const assertAboutOmitted = (where: string, reply: unknown): void => {
    const about = (reply as { readonly about?: Readonly<Record<string, unknown>> }).about;
    if (about === undefined || about === null) assert.fail(`${where} has no about`);
    assert.deepEqual(["values" in about, "seed" in about], [false, false], `${where} about carries a launch field`);
  };

  const at = box({ "*": { says: { ok: true } } });
  const mcp = await client(t, at.env);
  const r = rng(0x5eed_1a7e);
  type Case = { readonly nodes: readonly object[]; readonly sent: string | Readonly<Record<string, string>>; readonly values: readonly string[]; readonly map?: Readonly<Record<string, string>>; readonly seed?: string };
  const cases: Case[] = [];
  for (let nth = 0; nth < 6; nth += 1) {
    if (nth < 3) {
      const built: Record<string, string> = {};
      const used = new Set<string>();
      for (let count = r.int(3) + 1; count > 0; count -= 1) {
        const key = keyOf(r, used);
        used.add(key);
        built[key] = textOf(r, Object.keys(built).length === 0 ? 800 + r.int(600) : 12 + r.int(36), MAP_UNUSUAL);
      }
      cases.push({ nodes: [agent("a", { goal: `Read ${Object.keys(built).map((key) => `{run.${key}}`).join(" ")}.` })], sent: built, values: Object.values(built), map: built });
    } else {
      const seed = textOf(r, nth === 5 ? 900 + r.int(700) : 12 + r.int(36), UNUSUAL);
      cases.push({ nodes: [agent("a")], sent: seed, values: [seed], seed });
    }
  }
  const runs = await Promise.all(cases.map((one, nth) => at.ok("run", at.file(`graph-${String(nth)}.json`, { name: "box", nodes: one.nodes }), "--values", JSON.stringify(one.sent))));
  const waited = await Promise.all(runs.map((made) => at.ok("wait", String(made.run), "--detail")));
  for (const [nth, one] of cases.entries()) {
    const run = String(runs[nth]?.run);
    const replies: readonly (readonly [string, unknown])[] = [
      ["status --detail", await at.ok("status", run, "--detail")],
      ["wait --detail", waited[nth]],
    ];
    for (const [where, reply] of replies) {
      assertAboutOmitted(where, reply);
      assertNoLeak(where, reply, one.values);
    }
    for (const action of ["status", "wait"] as const) {
      const result: unknown = await mcp.weef({ action, run, detail: true, ...(action === "wait" ? { timeout_s: 0 } : {}) });
      const reply = (result as { readonly reply?: unknown }).reply ?? result;
      assertAboutOmitted(`MCP ${action} --detail`, reply);
      assertNoLeak(`MCP ${action} --detail`, result, one.values);
    }
    const db = new DatabaseSync(join(at.home, "runs", run, "run.sqlite"), { timeout: 10_000 });
    const about = JSON.parse(String(db.prepare("SELECT body FROM about").get()?.["body"])) as { readonly values?: Readonly<Record<string, string>>; readonly seed?: string };
    db.close();
    if (one.map === undefined) assert.equal(about.seed, one.seed, "the store lost the seed");
    else assert.deepEqual(about.values, one.map, "the store lost the launch values");
  }
  assert.equal(await mcp.close(), 0);
});

test("--detail keeps a gate's filled question and the notice keeps its filled question and context", async () => {
  const at = box();
  const asked = "ZZTEST-GATE-QUESTION";
  const context = "ZZTEST-GATE-CONTEXT";
  const key = "ZZTEST-GATE-VALUE";
  const hint = "ZZTEST-GATE-HINT";
  const run = await at.start([{ id: "ship", type: "gate", question: `Check ${asked} {run.KEY}?`, context: `See ${context} {run.HINT}.`, options: ["yes", "no"] }],
    "--owner", "gate:op", "--values", JSON.stringify({ KEY: key, HINT: hint }));
  for (const verb of ["status", "wait"] as const) {
    const shown = await at.ok(verb, run, "--detail");
    const gate = shown.view.steps.find((step: { id: string }) => step.id === "ship");
    assert.equal(gate.question, `Check ${asked} ${key}?`);
    assert.ok(!("values" in shown.about), `about carries the launch values: ${JSON.stringify(shown.about)}`);
  }
  const notice = await at.ok("inbox", "--owner", "gate:op");
  assert.ok(notice.text.includes(`Check ${asked} ${key}?`) && notice.text.includes(`See ${context} ${hint}.`), notice.text);
  await at.ok("stop", run);
});

test("a fan-out's answer in a reply is the step's own answer, with its file", async () => {
  const at = box({ "fan#0": { says: { n: 0 } }, "fan#1": { says: { n: 1 } } });
  const file = at.graph([agent("fan", { fanout: { goal: "do {item}", items: ["p", "q"], quorum_mode: "all" } })], { result: "fan" });
  const { run } = await at.ok("run", file);
  const id = String(run);
  const { result } = await at.ok("wait", id);
  const node = join(at.home, "runs", id, "run", "nodes", "fan.json");
  assert.deepEqual([result.step, result.file, Array.isArray(result.output.all_results)], ["fan", node, true]);
  const fan = (await at.ok("status", id, "--detail")).view.steps.find((step: { id: string }) => step.id === "fan");
  assert.deepEqual([fan.output, fan.file], [result.output, node]);
  assert.ok(fan.items.every((item: Record<string, unknown>) => !("output" in item) && !("outputHead" in item)));
});

test("a driver does not hold what its agents print and nobody reads", { skip: !existsSync("/proc/self/status") && "the driver's memory is read from /proc, which this machine does not have" }, async (t) => {
  const at = box({ "a#0": { says: { n: 1 }, chattersMb: 200, waitsFor: "read" } });
  // With a limit on its turns the driver looks at what the agent has printed while it is at work.
  const run = await at.start([agent("a", { max_turns: 5 })]);
  // A failed look does not leave the agent waiting for its file.
  t.after(() => { if (existsSync(at.home)) at.file("read.go", {}); });
  const printed = join(at.home, "runs", run, "rounds", encodeURIComponent("a#0/1"), "stdout");
  await until(() => statSync(printed, { throwIfNoEntry: false })?.size ?? 0, (size) => size > 200e6);
  await sleep(1500);
  const [driver] = driversOf(run);
  at.file("read.go", {});
  const peakKb = rssKb(driver ?? 0) ?? 0;
  // One that reads all of it at each look takes 1000 MB.
  assert.ok(peakKb < 500_000, `the driver took ${String(peakKb)} kB`);
  const { steps } = await at.ok("wait", run);
  assert.equal(steps.a.state, "done");
  rmSync(at.home, { recursive: true });
});

test("a step whose login is at its limit says until when it waits and why, and a driver that dies meanwhile leaves the wait to the next", async () => {
  const untilMs = Date.now() + 9000;
  const refused = "Every credential is rate-limited.";
  const at = box({ "*": { refused, untilMs } });
  const run = await at.start([agent("a", { timeout: 60, retry: { transient: 1, bounded: 0 } })]);
  const { out } = await until(() => at.weef("status", run), (said) => said.out?.steps?.a?.retryAtMs === untilMs);
  assert.deepEqual([out.status, out.steps.a.state, out.steps.a.retryWhy], ["running", "running", `model error: ${refused}`]);
  for (const pid of driversOf(run)) process.kill(pid, "SIGKILL");
  await until(() => driversOf(run), (pids) => pids.length === 0);
  at.file("script.json", { "*": { says: { ok: true } } });
  const { status, steps, endedAtMs } = await at.ok("wait", run);
  assert.deepEqual([status, "retryAtMs" in steps.a], ["done", false]);
  assert.ok(endedAtMs >= untilMs, `it was asked ${String(untilMs - endedAtMs)} ms before the limit was over`);
});
