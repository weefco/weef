import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { agent, box, CLI, driversOf, lives, until } from "./support/box.ts";

test("a run goes on in the background, and says how it ended", async () => {
  const { start, ok, weef, calls } = box({ "a#0": { says: { n: 1 } }, "b#0": { says: { n: 2 } } });
  const run = await start([agent("a"), agent("b", { after: ["a"] })]);
  const { code, out } = await weef("wait", run);
  assert.deepEqual([code, out.status, out.on], [0, "done", "standin"]);
  assert.deepEqual(Object.entries(out.steps).map(([id, step]) => [id, (step as { state: string }).state]), [["a", "done"], ["b", "done"]]);
  assert.match(calls()[1]?.prompt ?? "", /"n": ?1/u, "b was given the answer of a");
  assert.deepEqual((await ok("list")).runs.map(({ run: id, status, done }: { run: string; status: string; done: number }) => [id, status, done]), [[run, "done", 2]]);
  assert.equal((await weef("status", "no-such-run")).code, 2);
});

test("a run that failed says so by its exit code, and `retry` runs only what failed", async () => {
  const { start, ok, weef, calls, file } = box({ "a#0": { says: {} }, "b#0": { says: {}, refused: "error code: 400 - no" } });
  const run = await start([agent("a"), agent("b", { after: ["a"] })]);
  const { code, out } = await weef("wait", run);
  assert.deepEqual([code, out.status, out.failed], [1, "failed", ["b"]]);
  file("script.json", { "*": { says: { ok: true } } });
  assert.deepEqual((await ok("retry", run)).again, ["b"]);
  assert.equal((await ok("wait", run)).status, "done");
  assert.deepEqual(calls().map(({ key }) => key), ["a#0", "b#0", "b#0@1"]);
});

test("a question holds the run until somebody answers it", async () => {
  const { start, ok, weef } = box();
  const run = await start([{ id: "go", type: "gate", question: "Ship it?", options: ["yes", "no"] }, agent("a", { after: ["go"] })]);
  const held = await ok("wait", run);
  assert.deepEqual([held.status, held.questions], ["held", [{ gate: "go", question: "Ship it?", options: ["yes", "no"] }]]);
  await until(() => driversOf(run), (pids) => pids.length === 0);
  assert.equal((await weef("release", run, "go", "perhaps")).code, 3, "it takes only its options");
  await ok("release", run, "go", "yes");
  assert.equal((await ok("wait", run)).status, "done");
});

test("an answer of `release` is every word behind its gate, also where it looks like an option, and `--lane-key` names the run of both verbs", async () => {
  const { start, ok, calls } = box({ "a#0": { says: {}, waitsFor: "a" } });
  const run = await start([{ id: "go", type: "gate", question: "Ship it?" }, agent("a", { after: ["go"] })], "--lane-key", "ship");
  assert.equal((await ok("wait", "--lane-key", "ship")).status, "held");
  assert.equal((await ok("steer", "--lane-key", "ship", "a", "wait", "--model", "small")).step, "a");
  await ok("release", "--lane-key", "ship", "go", "use", "--model", "gpt", "and", "stop");
  await until(calls, (all) => all.length === 1);
  assert.equal((await ok("status", run)).status, "running");
  assert.match(calls()[0]?.prompt ?? "", /"answer": "use --model gpt and stop"/u);
  await ok("stop", run);
});

test("a question whose time is up with no answer to fall back on still holds the run, and `wait` says so", async () => {
  const { start, ok } = box({ "a#0": { says: {}, calls: 40, paceMs: 50 } });
  const run = await start([{ id: "go", type: "gate", question: "Ship it?", options: ["yes", "no"], hold_timeout: 1 }, agent("a")]);
  await until(() => driversOf(run), (pids) => pids.length === 0);
  assert.equal((await ok("wait", run)).status, "held");
});

test("a driver that is killed loses nothing: the next one finds the agent at its work", async () => {
  const { start, ok, calls, file } = box({ "a#0": { says: { n: 1 }, waitsFor: "looked" }, "b#0": { says: { n: 2 } } });
  const run = await start([agent("a"), agent("b", { after: ["a"] })]);
  await until(calls, (all) => all.length === 1);
  const [driver] = driversOf(run);
  process.kill(driver ?? 0, "SIGKILL");
  assert.equal((await until(() => ok("status", run), ({ status }) => status === "interrupted")).status, "interrupted");
  assert.ok(lives(calls()[0]?.pid ?? 0), "the agent outlives its driver");
  file("script.json", { "*": { says: { n: 2 } } });
  file("looked.go", {});
  assert.equal((await ok("wait", run)).status, "done");
  assert.deepEqual(calls().map(({ key }) => key), ["a#0", "b#0"], "no agent was started twice");
});

test("a run whose drivers all die says so, and goes on once they live", async () => {
  const { start, ok, weefAs } = box({ "*": { says: {}, calls: 20, paceMs: 50 } });
  const run = await start([agent("a")]);
  for (const pid of driversOf(run)) process.kill(pid, "SIGKILL");
  const dies = { BUN_OPTIONS: `--preload ${join(import.meta.dirname, "support/die-at-commit.mjs")}`, WEEF_DIE_AT: "1", WEEF_DIE_AFTER: "0" };
  const { code, out } = await weefAs(dies, "wait", run);
  assert.equal(code, 4);
  assert.match(out.refused.error, /5 drivers of run .* have died one after the other/u);
  assert.equal((await ok("wait", run)).status, "done");
});

test("an agent that goes on past its turn limit is ended, on a harness that knows no limit", async () => {
  const { start, weef, calls } = box({ "a#0": { says: { n: 1 }, calls: 1000, paceMs: 50 } });
  const run = await start([agent("a", { max_turns: 3 })]);
  const { code, out } = await weef("wait", run);
  assert.deepEqual([code, out.steps.a.state, out.steps.a.errorClass], [1, "failed", "cap_exhausted"]);
  assert.ok(!lives(calls()[0]?.pid ?? 0));
});

test("a command runs once somebody has allowed exactly that one", async () => {
  const { weef, ok, graph, runs, home } = box();
  const file = graph([{ id: "mark", type: "exec", argv: ["/bin/sh", "-c", "echo ran >> ../mark"] }]);
  const { code, out } = await weef("run", file);
  assert.deepEqual([code, out.refused.errorType, runs()], [2, "exec_approval_required", []], "nothing was written");
  const [{ approve, asks }] = out.refused.commands;
  assert.match(asks, /echo ran/u);
  assert.equal((await weef("run", file, "--approve", "somethingelse")).code, 2);
  const { run } = await ok("run", file, "--approve", approve);
  assert.equal((await ok("wait", run)).status, "done");
  assert.equal(readFileSync(join(home, "runs", run, "mark"), "utf8"), "ran\n");
});

test("a request on stdin names the commands it may run beside it, as a run at a shell does", async () => {
  const { env, ok, graph, runs, home } = box();
  const file = graph([{ id: "mark", type: "exec", argv: ["/bin/sh", "-c", "echo ran >> ../mark"] }]);
  const ask = (...more: readonly string[]): Record<string, any> => {
    const { status, stdout } = spawnSync(process.execPath, [CLI, "ask", ...more], { env, encoding: "utf8", input: JSON.stringify({ action: "run", graph: JSON.parse(readFileSync(file, "utf8")) }) });
    return { code: status, ...JSON.parse(stdout) };
  };
  const { code, refused } = ask();
  assert.deepEqual([code, refused.errorType, runs()], [2, "exec_approval_required", []]);
  const { run } = ask("--approve", refused.commands[0].approve);
  assert.equal((await ok("wait", run)).status, "done");
  assert.equal(readFileSync(join(home, "runs", run, "mark"), "utf8"), "ran\n");
});

test("a run that is only judged says which commands still want a yes, as the run itself would", async () => {
  const { weef, ok, graph, runs } = box();
  const file = graph([{ id: "x", type: "exec", argv: ["/bin/echo"] }]);
  const [{ approve }] = (await weef("run", file)).out.refused.commands;
  const judged = JSON.stringify((await weef("run", file, "--dry-run")).out);
  assert.ok(judged.includes(approve), `it names no command: ${judged}`);
  assert.doesNotMatch(JSON.stringify(await ok("run", file, "--dry-run", "--approve", approve)), new RegExp(approve, "u"), "one that has its yes wants none");
  assert.deepEqual(runs(), []);
});

test("the check of a gate needs the same yes, and does not pass for the session that started the run", async () => {
  const { weef, weefAs, ok, graph, runs, home } = box();
  const file = graph([{ id: "go", type: "gate", wait: { every_s: 1, timeout_s: 20, until_argv: ["/bin/sh", "-c", 'echo "[$STANDIN_SESSION]" > ../seen'] } }]);
  const { code, out } = await weef("run", file);
  assert.deepEqual([code, out.refused.errorType, runs()], [2, "exec_approval_required", []]);
  assert.match(out.refused.commands[0].asks, /with every variable there is/u);
  const { out: { run } } = await weefAs({ STANDIN_SESSION: "s1" }, "run", file, "--approve", out.refused.commands[0].approve);
  assert.equal((await ok("wait", run)).status, "done");
  assert.equal(readFileSync(join(home, "runs", run, "seen"), "utf8"), "[]\n");
});

test("a command that names its program for `env` to find runs as it was allowed", async () => {
  const { weef, ok, graph } = box();
  const file = graph([{ id: "x", type: "exec", argv: ["env", "sh", "-c", "true"] }]);
  const { run } = await ok("run", file, "--approve", (await weef("run", file)).out.refused.commands[0].approve);
  assert.equal((await ok("wait", run)).status, "done");
});

test("what the harness cannot do is refused before anything is written, step by step", async () => {
  const { weef, graph, runs } = box();
  const { code, out } = await weef("run", graph([agent("look", { read_only: true }), agent("b")]));
  assert.deepEqual([code, out.refused.errorType, out.refused.errors.map(({ node }: { node: string }) => node), runs()], [2, "harness_cannot", ["look"], []]);
  assert.match(out.refused.error, /read_only/u);
  assert.equal((await weef("run", graph([agent("a")]), "--on", "nosuch")).code, 2);
});

test("a run that is over as it starts says which file kept it from starting", async () => {
  const at = box({});
  const ledger = [{ source: "a.doc", artifact: { file: "in/x.txt" } }];
  const { warnings } = await at.ok("run", at.graph([{ id: "a", type: "echo", output: { doc: "d" } }, agent("b", { after: ["a"], goal: "g {item}", fanout: { items: ["x"], ledger } })]));
  assert.match((warnings as readonly string[]).join("\n"), /as soon as it starts: crashed: ledger admission: .*item 0 is missing source artifact 'in\/x\.txt'/u);
});

test("a lane has one run at a time", async () => {
  const { start, ok, graph, file } = box({ "a#0": { says: {}, waitsFor: "asked" } });
  const run = await start([agent("a")], "--lane-key", "team/x");
  assert.deepEqual(await ok("run", graph([agent("a")]), "--lane-key", "team/x"), { run, existing: true, status: "running" });
  file("asked.go", {});
  await ok("wait", "--lane-key", "team/x");
  assert.notEqual((await ok("run", graph([agent("a")]), "--lane-key", "team/x")).run, run);
});

test("the session that starts a run is told its news once, and an agent does not pass for that session", async () => {
  const { weefAs, graph, calls } = box();
  const me = { STANDIN_SESSION: "s1" };
  const { out: { run } } = await weefAs(me, "run", graph([agent("a"), { id: "go", type: "gate", question: "Ship it?", options: ["yes", "no"], after: ["a"] }]));
  const { out: news } = await until(() => weefAs(me, "inbox"), ({ out }) => out.notices.length > 0);
  assert.match(news.text, /Ship it\?[\s\S]*weef release \S+ go yes/u);
  assert.deepEqual((await weefAs(me, "inbox")).out.notices, []);
  assert.deepEqual((await weefAs({ STANDIN_SESSION: "s2" }, "inbox")).out.notices, []);
  assert.equal(calls()[0]?.run, run);
  assert.equal(calls()[0]?.hidden, undefined);
});

test("two that ask for the news of one session at once are both answered, also when one takes the mark from under the other", async () => {
  const { home, weefAs, graph } = box();
  const me = { STANDIN_SESSION: "s1" };
  const { out: { run } } = await weefAs(me, "run", graph([agent("a")]));
  await weefAs({}, "wait", run);
  const held = join(home, "held");
  const late = weefAs({ ...me, BUN_OPTIONS: `--preload ${join(import.meta.dirname, "support/hold-at-mark.mjs")}`, WEEF_HELD: held }, "inbox");
  await until(() => existsSync(held), (is) => is);
  const quick = await weefAs(me, "inbox");
  rmSync(held);
  const { code, stderr, out } = await late;
  assert.deepEqual([code, out?.notices], [0, []], stderr);
  assert.match(quick.out.text, /The run is over: done/u);
});

test("an amendment changes one step, and what stands is not run again", async () => {
  const { start, ok, calls, file } = box({ "a#0": { says: { n: 1 } }, "b#0": { says: {}, refused: "error code: 400 - no" } });
  const run = await start([agent("a"), agent("b", { after: ["a"] })]);
  await until(() => ok("status", run), ({ status }) => status === "failed");
  file("script.json", { "*": { says: { ok: true } } });
  const patch = file("patch.json", { nodes: { b: { goal: "Do b another way." } } });
  assert.deepEqual((await ok("diff", run, "--patch", patch)).again, ["b"]);
  await ok("amend", run, "--patch", patch);
  assert.equal((await ok("wait", run)).status, "done");
  assert.deepEqual(calls().map(({ key }) => key), ["a#0", "b#0", "b#0@1"]);
  assert.match(calls()[2]?.prompt ?? "", /another way/u);
});

test("a reader that is slower than the command gets all that it prints", async () => {
  const { ok, graph, env } = box();
  const description = "x".repeat(300_000);
  await ok("save", "big", graph([agent("a")], { description }));
  // A shell pipe holds 64 KB; the socket that `box` reads holds more.
  const { stdout } = await promisify(execFile)("/bin/sh", ["-c", '"$0" "$@" | (sleep 1; cat)', process.execPath, CLI, "library", "big"], { env, maxBuffer: 2 ** 24 });
  assert.ok(stdout.length > description.length, `only ${String(stdout.length)} characters came through`);
  assert.equal(JSON.parse(stdout).graph.description, description);
});

test("a graph is saved with places for values, and run by its name", async () => {
  const { ok, weef, graph, calls } = box();
  await ok("save", "report", graph([agent("a", { goal: "Report on {run.TOPIC}." })]), "--description", "a report");
  assert.deepEqual((await ok("library")).library.map(({ name }: { name: string }) => name), ["report"]);
  assert.equal((await weef("run", "--from", "report")).code, 2, "a value is missing");
  const { run } = await ok("run", "--from", "report", "--values", '{"TOPIC": "rain"}');
  await ok("wait", run);
  assert.match(calls()[0]?.prompt ?? "", /Report on rain\./u);
});

test("save keeps what was said of a graph, warns of a param nothing uses, and counts its steps", async () => {
  const { ok, weef, graph, file, home } = box();
  const saved = await ok("save", "report", graph([agent("a", { goal: "Report on {run.TOPIC}." }), agent("b", { after: ["a"] })]),
    "--params", '{"TOPIC": {"desc": "What on."}, "TONE": {"desc": "How."}}', "--by", "crew", "--source", "graphs/report.json");
  assert.deepEqual(saved.nodes, 2);
  assert.deepEqual(saved.warnings, ["params: no text of the graph uses TONE"]);
  const card = await ok("library", "report");
  assert.deepEqual([card.owner, card.source, card.params], ["crew", "graphs/report.json", { TOPIC: { required: true, desc: "What on." } }]);
  const onDisk = JSON.parse(readFileSync(join(home, "library", "report.json"), "utf8")) as { meta: { params: object } };
  assert.deepEqual(Object.keys(onDisk.meta.params), ["TOPIC", "TONE"]);
  assert.equal((await weef("save", "report", file("g.json", { name: "g", nodes: [{ id: "a", type: "agent", goal: "Do it." }] }), "--params", "[1]")).code, 2);
  const fromFile = await ok("save", "plain", file("plain.json", { name: "plain", nodes: [{ id: "a", type: "agent", goal: "Do it." }] }), "--params", file("ps.json", { NOTE: { desc: "A note." } }));
  assert.deepEqual(fromFile.warnings, ["params: no text of the graph uses NOTE"]);
  assert.deepEqual((await ok("library", "plain")).params, undefined);
  const hosted = await ok("save", "hosted", graph([agent("a", { toolsets: ["web"] })]));
  assert.match(hosted.warnings[0], /^a launch of it is refused here: .*toolsets/u);
  const broken = await weef("save", "broken", graph([agent("a", { after: ["zzz"] })]));
  assert.deepEqual([broken.code, broken.out.refused.errorType], [2, "graph_invalid"]);
  assert.equal(existsSync(join(home, "library", "broken.json")), false);
});

test("`save` warns once of a graph's turn limits, on its steps or in its defaults", async () => {
  const { ok, graph } = box();
  const stepped = await ok("save", "stepped", graph([agent("a", { max_turns: 80 }), agent("b", { after: ["a"], max_turns: null, goal: "Do {item}.", fanout: { items: ["x", "y"] } })]));
  assert.equal(stepped.warnings?.length, 1);
  assert.match(stepped.warnings[0], /^max_turns: set on a\. .*cap_exhausted/u);
  const defaulted = await ok("save", "defaulted", graph([agent("a"), agent("b", { after: ["a"] })], { defaults: { max_turns: 80 } }));
  assert.equal(defaulted.warnings?.length, 1);
  assert.match(defaulted.warnings[0], /^max_turns: set on defaults\. /u);
  const many = await ok("save", "many", graph(["a", "b", "c", "d", "e", "f"].map((id, i) => agent(id, { ...(i === 0 ? {} : { after: [String.fromCharCode(id.charCodeAt(0) - 1)] }), max_turns: 80 }))));
  assert.equal(many.warnings?.length, 1);
  assert.match(many.warnings[0], /^max_turns: set on a, b, c, d, e and 1 more\. /u);
  const none = await ok("save", "none", graph([agent("a", { max_turns: null })]));
  assert.equal(none.warnings, undefined);
});

test("`save` takes the graph of a run, and says when the run had values in it", async () => {
  const { start, ok, weef, file, graph } = box();
  const run = await start([agent("a", { goal: "Report on {run.TOPIC}." })], "--values", '{"TOPIC":"rain"}');
  await ok("wait", run);
  const saved = await ok("save", "from-run", "--run", run);
  assert.deepEqual(saved, { saved: "from-run", nodes: 1, warnings: ["the graph has the values of that run in it: TOPIC"] });
  assert.match(JSON.stringify((await ok("library", "from-run")).graph), /Report on rain\./u);
  // A graph with an include cannot be saved from its run: the copy would not follow what it includes.
  await ok("save", "child", file("c.json", { name: "child", nodes: [{ id: "a", type: "agent", goal: "Do it." }] }));
  const parent = file("p.json", { name: "parent", nodes: [{ id: "first", type: "agent", goal: "Do first." }], include: [{ as: "q", use: "child", after: ["first"] }] });
  const { out: { run: withInclude } } = await weef("run", parent);
  const frozen = await weef("save", "frozen", "--run", withInclude);
  assert.equal(frozen.code, 2);
  assert.match(frozen.out.refused.error, /would not follow/u);
  assert.equal((await weef("save", "x", "--run", "no-such-run")).code, 2);
  assert.equal((await weef("save", "x")).code, 2);
  assert.equal((await weef("save", "x", graph([agent("a")]), "--run", run)).code, 2);
});

test("`library` counts the tags of every saved graph, and --check says what a launch would", async () => {
  const { ok, weef, graph, home } = box();
  await ok("save", "one", graph([agent("a")]), "--tags", "starter,domain:news");
  await ok("save", "two", graph([agent("a")]), "--tags", "starter");
  await ok("save", "hosted", graph([agent("a", { toolsets: ["web"] })]), "--tags", "starter");
  const listed = await ok("library", "--tags", "nobody");
  assert.deepEqual([listed.library, listed.tags], [[], { "domain:news": 1, starter: 3 }]);
  assert.equal(listed.library[0]?.check, undefined);
  writeFileSync(join(home, "library", "stale.json"), JSON.stringify({ name: "stale", nodes: [{ id: "a", type: "agent", goal: "Do it.", after: ["zzz"] }] }));
  const checked = await ok("library", "--tags", "starter", "--check");
  assert.deepEqual(checked.library.map(({ name, check }: { name: string; check: { ok: boolean; errorType?: string } }) => [name, check.ok, check.errorType]),
    [["hosted", false, "host_bound_key"], ["one", true, undefined], ["two", true, undefined]]);
  const bad = await ok("library", "--check");
  assert.deepEqual(bad.library.map(({ name, check }: { name: string; check: { ok: boolean } }) => [name, check.ok]),
    [["hosted", false], ["one", true], ["stale", false], ["two", true]]);
  const stale = await ok("library", "stale", "--check");
  assert.equal(stale.check.ok, false);
  assert.equal(stale.check.errors[0].msg, "references unknown 'after': zzz");
  const hosted = await ok("library", "hosted", "--check");
  assert.equal(hosted.check.errorType, "host_bound_key");
  assert.equal((await weef("library", "nothing")).code, 2);
});

test("`library <name>` says the launch that would run it, with a default for a value that has one", async () => {
  const { ok, graph } = box();
  await ok("save", "plain", graph([agent("a")]));
  const plain = await ok("library", "plain");
  assert.deepEqual(plain.launch, { from: "plain" });
  await ok("save", "report", graph([agent("a", { goal: "Report on {run.TOPIC}, {run.TONE}." })]), "--params", '{"TOPIC":{"desc":"What on."},"TONE":{"default":"dry"}}');
  const report = await ok("library", "report", "--check");
  assert.deepEqual(report.launch, { from: "report", values: { TOPIC: "", TONE: "" } });
  assert.deepEqual(report.check, { ok: true });
  // A value that has no default gets an empty text.
  await ok("save", "typed", graph([agent("a", { goal: "Use {run.TOPIC}, {run.TONE}." })], { run_context: { required: ["TOPIC"], defaults: { TONE: "dry" } } }));
  const typed = await ok("library", "typed");
  assert.deepEqual(typed.launch, { from: "typed", values: { TONE: "dry", TOPIC: "" } });
});

test("a shelf graph is listed apart, read where a saved graph is named, and nobody saves into it", async () => {
  const { graph, file, weefAs, home } = box();
  const shelf = join(home, "shelf");
  mkdirSync(shelf, { recursive: true });
  writeFileSync(join(shelf, "report.json"), JSON.stringify({ meta: { tags: ["starter"] }, graph: { name: "report", nodes: [{ id: "a", type: "agent", goal: "Report on {run.TOPIC}.", retry: { transient: 0, bounded: 0 } }] } }));
  const at = (args: readonly string[]) => weefAs({ WEEF_SHELF: shelf }, ...args);
  const said = async (args: readonly string[]): Promise<any> => {
    const { code, out, stderr } = await at(args);
    assert.equal(code, 0, `${args.join(" ")}: ${stderr}${JSON.stringify(out)}`);
    return out;
  };
  assert.deepEqual((await said(["library"])).library, []);
  assert.deepEqual((await said(["library", "general/report"])).params, { TOPIC: { required: true } });
  const parent: object = { name: "parent", nodes: [{ id: "first", type: "agent", goal: "Do first." }], include: [{ as: "q", use: "general/report", seeds: { TOPIC: "rain" }, after: ["first"] }] };
  const includes = await said(["save", "parent", file("parent.json", parent)]);
  assert.deepEqual([includes.saved, includes.nodes], ["parent", 1]);
  assert.deepEqual((await said(["library", "parent"])).includes, ["general/report"]);
  const before = readFileSync(join(shelf, "report.json"), "utf8");
  const refused = await at(["save", "general/report", graph([agent("a")])]);
  assert.deepEqual([refused.code, refused.out.refused.errorType], [2, "library_name"]);
  assert.equal(readFileSync(join(shelf, "report.json"), "utf8"), before);
  const { code, out } = await weefAs({ WEEF_SHELF: join(home, "no-such-shelf") }, "library", "general/report");
  assert.deepEqual([code, out.refused.errorType], [2, "library_not_found"]);
});

test("every graph that ships on the general shelf is found by its name and passes the door", async () => {
  const { ok } = box();
  const folder = join(import.meta.dirname, "../library/general");
  const names = readdirSync(folder).filter((file) => file.endsWith(".json")).map((file) => `general/${file.slice(0, -5)}`);
  assert.equal(names.length, 18);
  for (const name of names) {
    const shown = await ok("library", name, "--check") as { readonly nodes: number; readonly check: { readonly ok: boolean }; readonly launch: { readonly from: string } };
    assert.ok(shown.nodes > 0, name);
    assert.equal(shown.check.ok, true, name);
    assert.equal(shown.launch.from, name, name);
  }
});

test("the agents of a run that somebody removes are ended", async () => {
  const { start, calls, home } = box({ "a#0": { says: {}, holds: true } });
  const run = await start([agent("a")]);
  await until(calls, (all) => all.length === 1);
  rmSync(join(home, "runs", run), { recursive: true, force: true });
  await until(() => lives(calls()[0]?.pid ?? 0), (is) => !is);
  await until(() => driversOf(run), (pids) => pids.length === 0);
  assert.ok(!existsSync(join(home, "runs", run, "run.sqlite")));
});

test("a command that runs when somebody removes its run is ended too", async () => {
  const { weef, ok, graph, home } = box();
  const file = graph([{ id: "long", type: "exec", argv: ["/bin/sh", "-c", "echo $$ > ../pid; sleep 600"] }]);
  const { run } = await ok("run", file, "--approve", (await weef("run", file)).out.refused.commands[0].approve);
  const pid = Number(await until(() => { try { return readFileSync(join(home, "runs", run, "pid"), "utf8"); } catch { return ""; } }, (text) => text !== ""));
  rmSync(join(home, "runs", run), { recursive: true, force: true });
  await until(() => lives(pid), (is) => !is);
});

test("the agents of a run are ended too when its removal makes the driver fail before it has looked", async () => {
  const { start, home, calls, file } = box({ "a#0": { says: {}, waitsFor: "never" }, "c#0": { says: {}, waitsFor: "c" } }, { harnesses: { standin: { module: "remover.ts" } } });
  const runs = JSON.stringify(join(home, "runs"));
  // The run goes as its last agent is about to be started, and the prompt of that one has no folder any more.
  writeFileSync(join(home, "remover.ts"), `import { rmSync } from "node:fs";
import standin from ${JSON.stringify(join(import.meta.dirname, "support/standin-adapter.ts"))};
export default { ...standin, start: (asked) => {
  if (asked.agent.key === "b#0" && asked.promptFile.startsWith(${runs})) rmSync(${runs}, { recursive: true, force: true });
  return standin.start(asked);
} };
`);
  await start([agent("a"), agent("c"), agent("b", { after: ["c"] })]);
  const { pid = 0 } = (await until(calls, ({ length }) => length === 2)).find(({ key }) => key === "a#0") ?? {};
  assert.ok(lives(pid));
  file("c.go", true);
  await until(() => existsSync(join(home, "runs")), (is) => !is);
  await until(() => lives(pid), (is) => !is);
});

test("a command is ended too when its driver finds the run half removed", async () => {
  const { weef, ok, graph, home } = box();
  const file = graph([{ id: "long", type: "exec", argv: ["/bin/sh", "-c", "echo $$ > ../pid; sleep 600"] }]);
  const { run } = await ok("run", file, "--approve", (await weef("run", file)).out.refused.commands[0].approve);
  const dir = join(home, "runs", run);
  const pid = Number(await until(() => { try { return readFileSync(join(dir, "pid"), "utf8"); } catch { return ""; } }, (text) => text !== ""));
  // The files of the command go before the store does, and the folder stays.
  for (const name of readdirSync(dir).sort()) rmSync(join(dir, name), { recursive: true, force: true });
  await until(() => driversOf(run), ({ length }) => length === 0);
  assert.equal(lives(pid), false);
});

test("what a command leaves in the background lives on when its run is over, and when its driver dies, and a command at work does not", async () => {
  const at = box({});
  const until1 = (name: string): string => `until [ -e ${at.home}/${name}.go ]; do sleep 0.05; done`;
  const nodes = [
    { id: "serve", type: "exec", argv: ["/bin/sh", "-c", `(${until1("serve")}) & echo $! > ${at.home}/helper`] },
    { id: "slow", type: "exec", argv: ["/bin/sh", "-c", `echo $$ >> ${at.home}/pids; ${until1("slow")}`], after: ["serve"] },
  ];
  const file = at.graph(nodes);
  const { out } = await at.weef("run", file);
  const run = String((await at.ok("run", file, "--approve", out.refused.commands.map(({ approve }: { approve: string }) => approve).join(","))).run);
  const pids = () => existsSync(join(at.home, "pids")) ? readFileSync(join(at.home, "pids"), "utf8").trim().split("\n").map(Number) : [];
  const [first = 0] = await until(pids, ({ length }) => length === 1);
  const helper = Number(readFileSync(join(at.home, "helper"), "utf8"));
  const [driver = 0] = driversOf(run);
  process.kill(driver, "SIGKILL");
  await until(() => lives(driver), (is) => !is);
  assert.equal(lives(first), true);
  await at.ok("tick");
  const [, second = 0] = await until(pids, ({ length }) => length === 2);
  assert.deepEqual([helper, first, second].map(lives), [true, false, true]);
  at.file("slow.go", "");
  assert.equal((await at.ok("wait", run)).status, "done");
  await until(() => driversOf(run), ({ length }) => length === 0);
  assert.equal(lives(helper), true);
  assert.deepEqual(readdirSync(join(at.home, "runs", run)).filter((name) => name.startsWith("command.")), []);
  at.file("serve.go", "");
  await until(() => lives(helper), (is) => !is);
});

test("a command that has closed its streams is gone too before the next driver starts it again", async (t) => {
  const { weef, ok, graph, home, file } = box({});
  const slow = graph([{ id: "slow", type: "exec", argv: ["/bin/sh", "-c", `exec < /dev/null > /dev/null 2>&1; echo $$ >> ${home}/pids; until [ -e ${home}/slow.go ]; do sleep 0.05; done`] }]);
  const { run } = await ok("run", slow, "--approve", (await weef("run", slow)).out.refused.commands[0].approve);
  const pids = () => existsSync(join(home, "pids")) ? readFileSync(join(home, "pids"), "utf8").trim().split("\n").map(Number) : [];
  t.after(() => { file("slow.go", ""); });
  const [first = 0] = await until(pids, ({ length }) => length === 1);
  const [driver = 0] = driversOf(run);
  process.kill(driver, "SIGKILL");
  await until(() => lives(driver), (is) => !is);
  assert.equal(lives(first), true, "it outlives its driver");
  await ok("tick");
  const [, second = 0] = await until(pids, ({ length }) => length === 2);
  assert.deepEqual([first, second].map(lives), [false, true], "the first start is still at work beside the second");
  file("slow.go", "");
  assert.equal((await ok("wait", run)).status, "done");
});

test("the check of a gate does not outlive its run", async () => {
  const { weef, ok, graph, home } = box();
  const file = graph([{ id: "go", type: "gate", wait: { timeout_s: 900, check_timeout_s: 600, until_argv: ["/bin/sh", "-c", "echo $$ > ../pid; sleep 600"] } }]);
  const { run } = await ok("run", file, "--approve", (await weef("run", file)).out.refused.commands[0].approve);
  const pid = Number(await until(() => { try { return readFileSync(join(home, "runs", run, "pid"), "utf8"); } catch { return ""; } }, (text) => text !== ""));
  await ok("stop", run);
  assert.ok(!lives(pid));
});

test("a weef home that is named from where one stands is the same one for the driver", async () => {
  const { home, weefAs, graph } = box();
  const { out: { run } } = await weefAs({ WEEF_HOME: relative(process.cwd(), home) }, "run", graph([agent("a")]));
  assert.equal((await weefAs({}, "wait", run)).out.status, "done");
});

test("`stop` ends the run and its agents", async () => {
  const { start, ok, calls, weef } = box({ "a#0": { says: {}, holds: true } });
  const run = await start([agent("a"), agent("b", { after: ["a"] })]);
  await until(calls, (all) => all.length === 1);
  await ok("stop", run);
  assert.ok(!lives(calls()[0]?.pid ?? 0), "it is gone when `stop` says so");
  assert.equal((await weef("wait", run)).out.status, "stopped");
  assert.equal(calls().length, 1);
});

/** A command that prints dies of its next line once its reader is gone. */
const SILENT = 'echo $$ > "$WEEF_HOME/command"; exec sleep 600';
const ENDS: readonly { readonly by: string; readonly nodes: readonly object[]; readonly end: (at: ReturnType<typeof box>, run: string) => Promise<unknown> }[] = [
  { by: "`stop`", nodes: [agent("a")], end: ({ ok }, run) => ok("stop", run) },
  { by: "`kill`", nodes: [agent("a")], end: ({ ok }, run) => ok("kill", run, "a") },
  { by: "its time limit", nodes: [agent("a", { timeout: 3 })], end: ({ weef }, run) => weef("wait", run) },
  // Its other item answers once the command is at work, and one answer is enough.
  { by: "the answer of another item", nodes: [agent("a", { goal: "Do {item}.", fanout: { items: ["x", "y"], quorum: 1 } })], end: ({ file, ok }, run) => { file("y.go", ""); return ok("wait", run); } },
];
for (const { by, nodes, end } of ENDS) {
  test(`a command that an agent runs is ended with it by ${by}, also in a process group of its own`, async (t) => {
    const at = box({ "a#0": { says: {}, holds: true, waitsFor: "never", runs: SILENT }, "a#1": { says: {}, waitsFor: "y" } });
    const run = await at.start(nodes);
    const command = await until(() => existsSync(join(at.home, "command")) ? Number(readFileSync(join(at.home, "command"), "utf8")) : 0, (pid) => pid > 0);
    t.after(() => { if (lives(command)) process.kill(command, "SIGKILL"); });
    assert.ok(lives(command), "the command is at work before");
    await end(at, run);
    const mine = at.calls().find(({ key }) => key === "a#0")?.pid ?? 0;
    await until(() => lives(mine), (is) => !is);
    await until(() => driversOf(run), (pids) => pids.length === 0);
    assert.ok(!lives(command), "its agent is gone and the run is over, and the command is still at work");
  });
}
