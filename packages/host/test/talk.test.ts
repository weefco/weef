import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { agent, box, driversOf, lives, until, type Said } from "./support/box.ts";
import { environOf } from "./support/procs.ts";

type Heard = { readonly to: string; readonly id: string; readonly text: string };

/** A weef home whose harness can be spoken to, and one session `me` that starts the runs. */
function talking(seats: Readonly<Record<string, object>>, chat: "idle" | "busy" | "gone" = "idle") {
  const at = box(seats, { harnesses: { talker: { module: join(import.meta.dirname, "support/talker-adapter.ts") } } });
  const own = join(at.home, "own");
  mkdirSync(own);
  const put = (name: string, text = ""): void => { writeFileSync(join(own, name), text); };
  if (chat !== "gone") put("chat-me", chat);
  const lines = <T>(name: string): readonly T[] => existsSync(join(own, name)) ? readFileSync(join(own, name), "utf8").trim().split("\n").map((line) => JSON.parse(line) as T) : [];
  const env = { TALKER_HOME: own, TALKER_SESSION: "me" };
  const say = (...args: readonly string[]): Promise<Said> => at.weefAs(env, ...args);
  const ok = async (...args: readonly string[]): Promise<Said["out"]> => {
    const { code, stderr, out } = await say(...args);
    assert.equal(code, 0, `${args.join(" ")}: ${stderr}${JSON.stringify(out)}`);
    return out;
  };
  return {
    ...at, own, put, say, ok, heard: () => lines<Heard>("heard"), steered: () => lines<{ readonly to: string; readonly text: string }>("steered"),
    start: async (nodes: readonly object[]): Promise<string> => String((await ok("run", at.graph(nodes))).run),
    letGo: (name: string) => { at.file(`${name}.go`, ""); },
    promptsOf: (key: string) => at.calls().filter((call) => call.key === key).map(({ prompt }) => prompt),
    gone: (run: string) => until(() => driversOf(run), (pids) => pids.length === 0),
  };
}
const fails = { refused: "HTTP 400: no" };
const running = (at: ReturnType<typeof talking>, run: string, step: string) => until(async () => (await at.weef("status", run)).out.steps[step].state as string, (state) => state === "running");

test("a session that is in no turn is told of a failure, a question and the end, each once and in its own words", async () => {
  const at = talking({ "a#0": fails, "b#0": { says: {}, waitsFor: "b" } });
  const run = await at.start([agent("a"), agent("b"), { id: "go", type: "gate", question: "Go on?", options: ["yes", "no"], after: ["b"] }]);
  await until(at.heard, ({ length }) => length === 1);
  at.letGo("b");
  await until(at.heard, ({ length }) => length === 2);
  await at.gone(run);
  assert.equal((await at.weef("release", run, "go", "yes")).code, 0);
  const [failure, question, end] = await until(at.heard, ({ length }) => length === 3);
  await at.gone(run);
  assert.match(failure?.text ?? "", /^Step a failed/mu);
  assert.match(failure?.text ?? "", new RegExp(`^To change it and run it again: ask \\{"action":"amend","run":"${run}","patch":`, "mu"));
  assert.match(question?.text ?? "", new RegExp(`^  ask \\{"action":"release","run":"${run}","gate":"go","answer":"yes"\\}$`, "mu"));
  assert.doesNotMatch(question?.text ?? "", /Step a failed/u);
  assert.match(end?.text ?? "", /^The run is over: failed/mu);
  assert.deepEqual([at.heard().length, (await at.ok("inbox")).notices], [3, []]);
});

test("a failed step's amend call names a field of its kind, and amend takes it with a real value", async () => {
  type AmendCall = { readonly patch: { readonly nodes: Record<string, Record<string, unknown>> } };
  const amendLine = (text: string): string | undefined => text.split("\n").find((one) => /^To change (?:it|its \w+) and run it again/u.test(one));
  const amendIn = (text: string): AmendCall => {
    const line = amendLine(text);
    assert.ok(line !== undefined, text);
    const start = line.indexOf("ask {");
    assert.ok(start >= 0, line);
    return JSON.parse(line.slice(start + 4)) as AmendCall;
  };
  const told = async (at: ReturnType<typeof talking>, run: string, step: string): Promise<string> =>
    await until(
      () => at.heard().filter(({ text }) => text.includes(`(${run})`)).map(({ text }) => text).join("\n"),
      (text) => text.includes(`Step ${step} failed`),
    );
  const start = async (at: ReturnType<typeof talking>, nodes: readonly object[]): Promise<string> => {
    const file = at.graph(nodes);
    const first = await at.say("run", file);
    if (first.code === 0) return String(first.out.run);
    assert.equal(first.out.refused?.errorType, "exec_approval_required", first.stderr);
    const ids = first.out.refused.commands.map(({ approve }: { readonly approve: string }) => approve).join(",");
    return String((await at.ok("run", file, "--approve", ids)).run);
  };
  const amend = async (at: ReturnType<typeof talking>, run: string, patch: object): Promise<void> => {
    const file = at.file("patch.json", patch);
    const first = await at.say("amend", run, "--patch", file);
    if (first.code === 0) return;
    assert.equal(first.out.refused?.errorType, "exec_approval_required", first.stderr);
    const ids = first.out.refused.commands.map(({ approve }: { readonly approve: string }) => approve).join(",");
    await at.ok("amend", run, "--patch", file, "--approve", ids);
  };
  {
    const at = talking({ "a#0": { says: {}, refused: "HTTP 400: no" }, "companion#0": { says: {}, waitsFor: "companion" }, "*": { says: {} } });
    const run = await start(at, [agent("a"), agent("companion")]);
    const call = amendIn(await told(at, run, "a"));
    const change = call.patch.nodes["a"];
    assert.deepEqual(change, { goal: "<another goal>" });
    assert.ok(change !== undefined);
    change["goal"] = "Do a again.";
    await amend(at, run, call.patch);
    at.letGo("companion");
    assert.equal((await at.ok("wait", run)).status, "done");
    await at.gone(run);
  }
  {
    const at = talking({ "companion#0": { says: {}, waitsFor: "companion" }, "*": { says: {} } });
    const run = await start(at, [{ id: "x", type: "exec", argv: ["/usr/bin/false"] }, agent("companion")]);
    const call = amendIn(await told(at, run, "x"));
    const change = call.patch.nodes["x"];
    assert.deepEqual(change, { argv: ["<another command>"] });
    assert.ok(change !== undefined);
    change["argv"] = ["/usr/bin/true"];
    await amend(at, run, call.patch);
    at.letGo("companion");
    assert.equal((await at.ok("wait", run)).status, "done");
    await at.gone(run);
  }
  {
    const at = talking({ "companion#0": { says: {}, waitsFor: "companion" }, "*": { says: {} } });
    const wait = { until_argv: ["/usr/bin/false"], every_s: 1, wait_s: 1, timeout_s: 2 };
    const run = await start(at, [{ id: "chk", type: "gate", wait }, agent("companion")]);
    const text = await told(at, run, "chk");
    assert.match(text, /edit wait in the call before sending: ask \{/u);
    const call = amendIn(text);
    const change = call.patch.nodes["chk"];
    assert.deepEqual(change, { wait });
    assert.ok(change !== undefined);
    change["wait"] = { ...wait, until_argv: ["/usr/bin/true"] };
    await amend(at, run, call.patch);
    at.letGo("companion");
    assert.equal((await at.ok("wait", run)).status, "done");
    await at.gone(run);
  }
  {
    const at = talking({ "companion#0": { says: {}, waitsFor: "companion" }, "*": { says: {} } });
    const keys = { n: "input.absent" };
    const run = await start(at, [{ id: "input", type: "echo", output: { correct: 42 } }, { id: "j", type: "join", after: ["input"], keys }, agent("companion")]);
    const text = await told(at, run, "j");
    assert.match(text, /edit keys in the call before sending: ask \{/u);
    const call = amendIn(text);
    const change = call.patch.nodes["j"];
    assert.deepEqual(change, { keys });
    assert.ok(change !== undefined);
    change["keys"] = { n: "input.correct" };
    await amend(at, run, call.patch);
    at.letGo("companion");
    assert.equal((await at.ok("wait", run)).status, "done");
    await at.gone(run);
  }
  {
    const at = talking({ "companion#0": { says: {}, waitsFor: "companion" }, "*": { says: {} } });
    const run = await start(at, [{ id: "e", type: "echo", publishes: true, output: { info: true } }, agent("companion")]);
    const text = await told(at, run, "e");
    assert.equal(amendLine(text), undefined, text);
    at.letGo("companion");
    assert.equal((await at.say("wait", run)).code, 1);
    await at.gone(run);
  }
});

test("a driver that dies as a session takes its news is followed by one that sends it again, which is one prompt", async () => {
  const at = talking({ "a#0": fails, "b#0": { says: {}, waitsFor: "b" } });
  at.put("mute");
  const run = await at.start([agent("a"), agent("b")]);
  await until(at.heard, ({ length }) => length === 1);
  await at.gone(run);
  rmSync(join(at.own, "mute"));
  await at.ok("tick");
  at.letGo("b");
  const [failure, end] = await until(at.heard, ({ length }) => length === 2);
  assert.match(failure?.text ?? "", /^Step a failed/mu);
  assert.match(end?.text ?? "", /^The run is over/mu);
  await at.gone(run);
});

test("the end of a run is not lost with the driver that was about to tell it", async () => {
  const at = talking({ "a#0": { says: {}, waitsFor: "a" } });
  at.put("lost");
  const run = await at.start([agent("a")]);
  at.letGo("a");
  await at.gone(run);
  assert.deepEqual(at.heard(), []);
  assert.notDeepEqual(readdirSync(join(at.home, "mail")), []);
  assert.match((await at.ok("inbox")).text, /The run is over: done/u);
});

test("a session that is busy, or that nobody can reach, finds its news with its next call", async () => {
  for (const chat of ["busy", "gone"] as const) {
    const at = talking({ "a#0": { says: {} } }, chat);
    const run = await at.start([agent("a")]);
    await until(() => existsSync(join(at.home, "mail")) && readdirSync(join(at.home, "mail")).length > 0, (is) => is);
    const { text, notices } = await at.ok("inbox");
    assert.match(text, /The run is over: done/u);
    assert.equal(notices.length, 1);
    await at.gone(run);
    assert.deepEqual(at.heard(), []);
  }
});

test("what the owner has read himself he is not told, and nobody hears of a stop", async () => {
  const at = talking({ "a#0": { says: {}, waitsFor: "a" }, "b#0": { says: {}, waitsFor: "b" } }, "busy");
  const run = await at.start([agent("a")]);
  at.letGo("a");
  assert.equal((await at.ok("wait", run)).status, "done");
  at.put("chat-me", "idle");
  await at.gone(run);
  const other = await at.start([agent("b")]);
  await running(at, other, "b");
  await at.ok("stop", other);
  await at.gone(other);
  assert.deepEqual(at.heard().filter(({ text }) => text.includes(run) || /stopped/u.test(text)), []);
});

test("a step gets every text once: with its first prompt, or in the turn that it is at", async () => {
  const at = talking({ "a#0": { says: {}, waitsFor: "a" }, "*": { says: {} } });
  const run = await at.start([agent("a"), agent("b", { after: ["a"] })]);
  await running(at, run, "a");
  const early = await at.ok("steer", run, "b", "MARK-ONE", "use the small font");
  assert.equal(early.delivered, false);
  assert.match(early.says, /first prompt/u);
  assert.equal((await at.ok("steer", run, "a", "MARK-TWO")).delivered, true);
  assert.deepEqual(at.steered().map(({ text }) => text), ["MARK-TWO"]);
  assert.equal(at.steered()[0]?.to, at.calls()[0]?.session);
  at.letGo("a");
  assert.equal((await at.ok("wait", run)).status, "done");
  const [b = ""] = at.promptsOf("b#0");
  assert.match(b, /\n\n## Late steering from the orchestrator\n- MARK-ONE use the small font\n\n/u);
  assert.doesNotMatch(at.promptsOf("a#0").join(""), /MARK/u);
  assert.equal((await at.say("steer", run, "b", "too late")).code, 3);
});

test("a text reaches its step word for word, also where it looks like options", async () => {
  const at = talking({ "a#0": { says: {}, waitsFor: "a" }, "*": { says: {} } });
  const run = await at.start([agent("a"), agent("b", { after: ["a"] })]);
  await running(at, run, "a");
  const dashed = await at.say("steer", run, "b", "- use the small font");
  const worded = await at.say("steer", run, "b", "start", "it", "with", "--model", "gpt", "and", "wait");
  const laned = await at.say("steer", run, "b", "--", "name", "it", "by", "--lane-key", "x", "--", "always");
  at.letGo("a");
  assert.equal((await at.ok("wait", run)).status, "done");
  const [b = ""] = at.promptsOf("b#0");
  assert.match(b, /^- start it with --model gpt and wait$/mu, worded.stderr);
  assert.match(b, /^- - use the small font$/mu, dashed.stderr);
  assert.match(b, /^- name it by --lane-key x -- always$/mu, laned.stderr);
});

test("an agent that died before its first reply gets a text again, in the new conversation that it begins", async () => {
  const at = talking({ "a#0": { refused: "error code: 500 - no" } });
  const run = await at.start([{ id: "go", type: "gate", question: "Go?", options: ["yes"] }, agent("a", { after: ["go"], retry: { transient: 1, bounded: 0 } })]);
  await at.ok("steer", run, "a", "MARK-ONE");
  await at.ok("release", run, "go", "yes");
  await at.say("wait", run);
  assert.deepEqual(at.calls().map(({ resumed, prompt }) => [resumed, prompt.includes("MARK-ONE")]), [[false, true], [false, true]]);
});

test("a prompt that goes again into the same conversation does not bring a text that the conversation has had", async () => {
  const at = talking({ "a#0": { says: {}, calls: 1, waitsFor: "never" } });
  const run = await at.start([{ id: "go", type: "gate", question: "Go?", options: ["yes"] }, agent("a", { after: ["go"] })]);
  await at.ok("steer", run, "a", "MARK-ONE");
  await at.ok("release", run, "go", "yes");
  await until(at.calls, ({ length }) => length === 1);
  // A session counts only from its first reply, so the agent says one before it dies.
  await until(
    () => readdirSync(join(at.home, "runs", run, "rounds")).map((id) => readFileSync(join(at.home, "runs", run, "rounds", id, "stdout"), "utf8")).join(""),
    (text) => /"type":"reply"/u.test(text),
  );
  process.kill(at.calls()[0]?.pid ?? 0, "SIGKILL");
  await until(at.calls, ({ length }) => length === 2);
  at.letGo("never");
  await at.say("wait", run);
  const [first, second, ...more] = at.calls();
  assert.deepEqual([more.length, second?.resumed, second?.session], [0, true, first?.session], "the second prompt is not in the conversation of the first");
  assert.deepEqual([first, second].map((call) => call?.prompt.split("- MARK-ONE").length), [2, 1], "how often each prompt has the text, and one more");
});

test("a text that cannot reach an agent is kept for the step's next start, and an agent may write to none", async () => {
  const at = talking({ "a#0": { says: {}, waitsFor: "never" }, "a#0@1": { says: {} } });
  at.put("deaf");
  const run = await at.start([agent("a")]);
  await running(at, run, "a");
  const { delivered, missed } = await at.ok("steer", run, "a", "MARK-ONE");
  assert.deepEqual([delivered, missed], [false, { "a#0": "it does not listen" }]);
  const { code: no, out: why } = await at.weefAs({ WEEF_RUN: run }, "steer", run, "a", "hello");
  assert.deepEqual([no, why.refused.errorType], [2, "steer_by_agent"]);
  await at.ok("kill", run, "a");
  await at.say("wait", run);
  await at.ok("retry", run);
  assert.equal((await at.ok("wait", run)).status, "done");
  assert.match(at.promptsOf("a#0@1")[0] ?? "", /- MARK-ONE\n/u);
});

test("a run keeps the home that it was started with, whoever starts its next driver", async () => {
  const at = talking({ "a#0": { says: {} } });
  const run = await at.start([{ id: "go", type: "gate", question: "Go?", options: ["yes"] }, agent("a", { after: ["go"] })]);
  await at.gone(run);
  await at.weefAs({ TALKER_HOME: "/somewhere/else", TALKER_SESSION: "" }, "release", run, "go", "yes");
  await until(at.heard, ({ length }) => length === 2);
  assert.equal(JSON.parse(JSON.stringify((await at.ok("status", run, "--detail")).about)).home, at.own);
  await at.gone(run);
});

test("every program of a run finds which one it is of, in the words of weef and in those of its harness", async () => {
  const at = talking({ "a#0": { says: {}, waitsFor: "a" } });
  const says = (name: string): readonly string[] => ["/bin/sh", "-c", `echo "$WEEF_RUN_DIR $WEEF_RUN_ID $TALKER_RUN" > ${name}`];
  const file = at.graph([{ id: "command", type: "exec", argv: says("command") }, { id: "check", type: "gate", wait: { until_argv: says("check"), timeout_s: 20 } }, agent("a", { after: ["command", "check"] })]);
  const { out } = await at.say("run", file);
  const run = String((await at.ok("run", file, "--approve", out.refused.commands.map(({ approve }: { approve: string }) => approve).join(","))).run);
  const [call] = await until(at.calls, ({ length }) => length === 1);
  const vars = environOf(call?.pid ?? 0);
  at.letGo("a");
  const dir = join(at.home, "runs", run, "run");
  const own = `${dir} ${run} talker of ${run}`;
  assert.deepEqual([`${vars["WEEF_RUN_DIR"]} ${vars["WEEF_RUN_ID"]} ${vars["TALKER_RUN"]}`, ...["command", "check"].map((name) => readFileSync(join(dir, name), "utf8").trim())], [own, own, own]);
  assert.equal((await at.ok("wait", run)).status, "done");
  await at.gone(run);
});

test("the harness has a word on what starts, tells its agent the rules and holds it to them", async () => {
  const at = talking({ "a#0": { says: {} } });
  const repo = join(at.home, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "dirty"), "");
  const file = at.graph([agent("a", { repo })]);
  const { code, out } = await at.say("run", file);
  assert.deepEqual([code, out.refused.errorType, at.runs()], [2, "harness_cannot", []]);
  assert.match(out.refused.error, /repo is not clean/u);
  rmSync(join(repo, "dirty"));
  const run = String((await at.ok("run", file)).run);
  assert.equal((await at.ok("wait", run)).status, "done");
  assert.match(at.promptsOf("a#0")[0] ?? "", new RegExp(`^Commit your work in ${repo}\\.\n\n`, "u"));
});

test("an agent that was killed before it said what it used is billed by the harness's own books", async () => {
  const at = talking({ "a#0": { says: {}, calls: 1, waitsFor: "never" } });
  const run = await at.start([agent("a")]);
  const stdout = join(at.home, "runs", run, "rounds", encodeURIComponent("a#0/1"), "stdout");
  await until(() => existsSync(stdout) && readFileSync(stdout, "utf8").includes('"call":true'), (is) => is);
  at.put("books", JSON.stringify({ input: 70, all: 900 }));
  await at.ok("kill", run, "a");
  await at.weef("wait", run);
  const record = readFileSync(join(at.home, "runs", run, "run/nodes/a.json"), "utf8");
  assert.match(record, /900/u, record);
});

test("`tick` starts a driver for a run that has lost its own, and says how many are going", async () => {
  const at = talking({ "a#0": { says: {}, waitsFor: "a" } });
  const run = await at.start([agent("a")]);
  await running(at, run, "a");
  const [driver = 0] = driversOf(run);
  process.kill(driver, "SIGKILL");
  await until(() => lives(driver), (is) => !is);
  assert.deepEqual(await at.ok("tick"), { going: 1, started: [run] });
  assert.equal(driversOf(run).length, 1);
  at.letGo("a");
  assert.equal((await at.ok("wait", run)).status, "done");
  assert.deepEqual(await at.ok("tick"), { going: 0, started: [] });
});
