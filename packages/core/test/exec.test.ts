import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject, JsonValue } from "../src/grammar/types.ts";
import {
  amendment, detail, drive, hostEnv, open, tell, trace, validate, view, want,
  type Command, type CommandEnd, type Harness, type Host, type Opening, type Probe, type Receipt, type Round, type RoundEnd, type Run, type StepView,
} from "../src/index.ts";

import { agent, NO_FILES } from "./support/simulate.ts";
const SERVES: Opening = { env: { ...hostEnv(), serves: { exec: true } }, model: { provider: "test", modelId: "test" }, runDir: "/run" };
const exec = (id: string, more: JsonObject = {}): JsonObject => ({ id, type: "exec", argv: ["/bin/sh", "-c", id], ...more });
const printed = (text: string): { readonly bytes: number; readonly head: string } => ({ bytes: Buffer.byteLength(text), head: text });
const ran = (stdout: string, more: Partial<Extract<CommandEnd, { kind: "ran" }>> = {}): CommandEnd => ({ kind: "ran", exit: 0, timedOut: false, durationMs: 5, stdout: printed(stdout), stderr: printed(""), ...more });
const result = (command?: CommandEnd) => ({ lastExit: null, stdoutTail: "", stderrTail: "", ...(command === undefined ? {} : { command }) });

/** A run whose commands and agents end when a test says so. */
class World {
  run: Run;
  nowMs = 1000;
  readonly files = new Map<string, string>();
  readonly #rounds: Record<string, Round> = {};
  readonly #probes: Record<string, ReturnType<typeof result> | { readonly lost: string }> = {};
  #commands = 0;

  constructor(nodes: readonly JsonObject[], root: JsonObject = {}) {
    const door = open({ name: "exec", ...root, nodes: [...nodes] }, SERVES, this.host);
    assert.ok("run" in door, "refused" in door ? JSON.stringify(door.refused) : "");
    this.run = door.run;
    this.#settle();
  }

  get host(): Host {
    const read = (path: string): Buffer | undefined => { const text = this.files.get(path); return text === undefined ? undefined : Buffer.from(text); };
    return { nowMs: this.nowMs, draw: () => 0, files: { read, count: () => 0, answer: () => undefined } };
  }
  get probes(): readonly Probe[] { return want(this.run).probes; }
  get atWork(): readonly string[] { return this.probes.map(({ gate }) => gate); }
  step(id: string): StepView { return view(this.run).steps.find((one) => one.id === id) ?? assert.fail(id); }
  record(id: string): JsonObject { return detail(this.run, id)?.record ?? {}; }

  /** The command of a step has ended like this. */
  ends(step: string, how: CommandEnd | undefined | { readonly lost: string }): this {
    const probe = this.probes.find(({ gate }) => gate === step) ?? assert.fail(`${step} is not at work, but ${this.atWork.join()}`);
    this.#probes[probe.id] = how !== undefined && "lost" in how ? how : result(how);
    this.#settle();
    return this;
  }
  tell(command: Command extends infer C ? C extends Command ? Omit<C, "id"> : never : never): Receipt {
    this.#commands += 1;
    const id = `c${String(this.#commands)}`;
    this.#settle([{ ...command, id } as Command]);
    return this.run.receipts?.[id] ?? assert.fail("no receipt");
  }
  amend(change: (nodes: Record<string, JsonValue>[]) => void): Receipt {
    const graph = structuredClone(this.run.launch.graph) as unknown as { nodes: Record<string, JsonValue>[] };
    change(graph.nodes);
    const door = amendment(this.run, graph, SERVES);
    assert.ok("launch" in door, "refused" in door ? JSON.stringify(door.refused) : "");
    return this.tell({ do: "amend", launch: door.launch, accept: door.discarded });
  }

  #settle(commands: readonly Command[] = []): void {
    let told = commands;
    for (let before = ""; before !== JSON.stringify(this.run); told = []) {
      before = JSON.stringify(this.run);
      this.nowMs += 1;
      this.run = JSON.parse(JSON.stringify(tell(this.run, told, { rounds: this.#rounds, probes: this.#probes }, this.host))) as Run;
    }
  }
}

test("the fields of an exec step are a closed set, and each has its bounds", () => {
  const rows = (more: JsonObject): readonly string[] => {
    const { a: _none, ...node } = { ...exec("a"), ...more } as Record<string, JsonValue>;
    const judged = validate({ name: "g", nodes: [node] }, SERVES.env);
    return judged.ok ? [] : [...new Set(judged.errors.map(({ field }) => field))];
  };
  for (const fine of [
    {}, { argv: ["sh", "-c", "echo $HOME {run.KEY} ~"] }, { cwd: "work/a" }, { timeout: 300 }, { timeout: 0.5 }, { stdin: "😀".repeat(65_536) }, { parse: "json" },
    { read_file: "out/a.json" }, { expect_exit: [0, 1, 255] }, { env: ["GH_TOKEN", "_x1"] }, { env: Array.from({ length: 16 }, (_, at) => `V${String(at)}`) },
  ]) assert.deepEqual(rows(fine), [], JSON.stringify(fine).slice(0, 90));
  for (const [field, values] of Object.entries({
    argv: [null, [], "ls", ["/bin/sh", ""], ["/bin/sh", 1], ["/bin/sh", "a\u0000"], ["no-such-program"], ["./here.sh"], ["{run.TOOL}"], ["sh", "relative.sh"]],
    cwd: ["", "/tmp", "~/x", "a/../b", "$HOME", "{run.X}", 1], read_file: ["", "/etc/hostname", "../out.json"],
    timeout: [0, -1, 301, "60", true], stdin: ["x".repeat(65_537), 1], parse: ["yaml", 1],
    expect_exit: [[], 0, [256], [-1], [1.5], [true]], env: [[], "HOME", ["1A"], ["A-B"], ["A", "A"], Array.from({ length: 17 }, (_, at) => `V${String(at)}`)],
  })) for (const value of values) assert.deepEqual(rows({ [field]: value as JsonValue }), [field], `${field}: ${JSON.stringify(value).slice(0, 60)}`);
  for (const key of ["goal", "inputs", "when", "on_skip", "on_fail", "publishes", "bead_close", "after_partial", "order_only", "read_only", "requires", "retry", "keys", "wait"]) {
    assert.ok(rows({ [key]: key === "when" ? "out.a.n == 1" : true }).includes(key), `${key} was let in`);
  }
});

test("only a host that runs commands takes a graph with one, at the start and in an amendment", () => {
  const nobody: Opening = { ...SERVES, env: hostEnv() };
  const host = new World([agent("a")]).host;
  const door = open({ name: "g", nodes: [exec("x"), agent("a")] }, nobody, host);
  assert.ok("refused" in door);
  assert.deepEqual(door.refused.errors.map(({ node, field }) => [node, field]), [["x", "type"]]);
  assert.match(door.refused.error, /^refused at launch: node x\.type is exec, and this harness runs no commands$/u);
  const world = new World([agent("a")]);
  assert.ok("refused" in amendment(world.run, { name: "g", nodes: [exec("x")] }, nobody));
});

test("an exec step may be the result of a run, and not what runs at its exit", () => {
  assert.ok(validate({ name: "g", nodes: [exec("a")], result: "a" }, SERVES.env).ok);
  const judged = validate({ name: "g", nodes: [agent("b"), exec("a")], on_exit: "a" }, SERVES.env);
  assert.ok(!judged.ok && judged.errors.some(({ field }) => field === "on_exit"));
});

test("a harness is handed the command as its author wrote it, with the bounds he left out", () => {
  const [plain, full] = new World([exec("a", { argv: ["/bin/echo", "{run.KEY}", "$HOME"] }), exec("b", { cwd: "work/b", timeout: 7, stdin: "in", env: ["TOKEN"] })]).probes;
  assert.deepEqual(plain, { id: "a#0/exec", gate: "a", argv: ["/bin/echo", "{run.KEY}", "$HOME"], cwd: "/run", timeoutS: 60, command: { stdin: "", env: [], keepBytes: 32_768 } });
  assert.deepEqual(full, { id: "b#0/exec", gate: "b", argv: ["/bin/sh", "-c", "b"], cwd: "/run/work/b", timeoutS: 7, command: { stdin: "in", env: ["TOKEN"], keepBytes: 32_768 } });
});

test("a program that is named by a bare name is the file its door judged, also behind env", () => {
  const [bare, behind] = new World([exec("a", { argv: ["sh", "-c", "a"] }), exec("b", { argv: ["env", "X=1", "sh", "-c", "b"] })]).probes;
  assert.match(bare?.file ?? "", /^\/.*\/sh$/u);
  assert.deepEqual(bare?.argv, ["sh", "-c", "a"]);
  assert.match(behind?.file ?? "", /^\/.*\/env$/u);
  assert.match(behind?.argv[2] ?? "", /^\/.*\/sh$/u);
});

test("commands start beside agents and beside a question, and no more of them at a time than agents may", () => {
  const world = new World([agent("work"), ...["a", "b", "c", "d"].map((id) => exec(id)), exec("late", { after: ["a"] })], { concurrency: 2 });
  assert.deepEqual([world.atWork, want(world.run).prompts.map(({ key }) => key)], [["a", "b"], ["work#0"]]);
  world.ends("a", ran(""));
  assert.deepEqual(world.atWork, ["b", "c"]);
  world.ends("b", ran("")).ends("c", ran(""));
  assert.deepEqual(world.atWork, ["d", "late"]);
  assert.equal(want(world.run).prompts.length, 1, "a command took the seat of an agent");

  // Read off the first document: nothing would wake the run for the question before the command is over.
  const door = open({ name: "asks", nodes: [exec("a"), { id: "ok", type: "gate", question: "go?" }] }, SERVES, world.host);
  assert.ok("run" in door);
  assert.deepEqual(view(door.run).steps.map(({ state }) => state), ["running", "asking"]);
  assert.equal(want(door.run).held, false, "the run waits for a person alone, with a command at work");
});

test("a step that aborts the run holds back its agents, and no command", () => {
  const world = new World([
    { id: "none", type: "echo", output: { items: [] } }, agent("fan", { after: ["none"], fanout: { goal: "do {item}", items_from: "none.items" } }),
    exec("a"), exec("b", { after: ["a"] }), agent("c", { after: ["a"] }),
  ]);
  world.ends("a", ran(""));
  assert.deepEqual([world.atWork, want(world.run).prompts.length], [["b"], 0]);
  world.ends("b", ran(""));
  const over = view(world.run);
  assert.deepEqual([over.state === "over" && over.why, world.step("b").state, world.step("c").state], ["aborted by fan", "done", "pending"]);
});

test("what a command prints is the answer of its step, as text or as JSON, and later steps read it", () => {
  const world = new World([
    exec("list", { parse: "json" }), exec("word"),
    agent("each", { after: ["list"], fanout: { goal: "do {item}", items_from: "list.files", quorum_mode: "all" } }),
    agent("read", { after: ["list", "word"], inputs: ["list.files"] }),
    agent("if", { after: ["list"], when: "out.list.files.1 == 'q'" }), agent("unless", { after: ["list"], when: "out.list.files.1 != 'q'" }),
    { id: "both", type: "join", after: ["list", "word"], keys: { first: "list.files.0", said: "word" } },
  ], { concurrency: 5 });
  world.ends("list", ran('{"files": ["p", "q"]}\n')).ends("word", ran("hello\n"));
  const texts = Object.fromEntries(want(world.run).prompts.map(({ key, text }) => [key, text]));
  assert.match(texts["each#0"] ?? "", /do p/u);
  assert.match(texts["each#1"] ?? "", /do q/u);
  assert.match(texts["read#0"] ?? "", /list\.files\n```json\n\[\s*"p",\s*"q"\s*\]/u);
  assert.match(texts["read#0"] ?? "", /hello/u);
  assert.deepEqual(world.record("both")["output"], { first: "p", said: "hello\n" });
  assert.deepEqual(["if", "unless"].map((id) => world.step(id).state), ["running", "skipped"]);
});

test("the record of a command has what it did and the ends of what it printed, and the trace has its answer alone", () => {
  const world = new World([exec("a")]);
  const [head, tail] = ["h".repeat(16_384), "😀".repeat(4096)];
  world.ends("a", ran("", { stdout: { bytes: 40_000, head, tail }, stderr: printed("oh"), durationMs: 12 }));
  const { output, stdout, stdout_tail, efp: _efp, fp_rule_version: _rule, ...rest } = world.record("a");
  assert.equal(stdout, `${head}\n…[truncated 7232 bytes]…\n${tail}`);
  assert.deepEqual([output, stdout_tail], [stdout, "😀".repeat(2048)]);
  assert.deepEqual(rest, { status: "done", exit_code: 0, duration_ms: 12, stdout_bytes: 40_000, stderr_bytes: 2, truncated: true, stderr: "oh", stderr_tail: "oh" });
  assert.deepEqual((trace(world.run) as { nodes: JsonObject }).nodes["a"], { output, status: "done", type: "exec" });
});

test("with read_file the answer is the file, looked for from where the command ran", () => {
  const world = new World([exec("a", { cwd: "work/a", read_file: "out.json", parse: "json" }), exec("b", { read_file: "big.txt" }), exec("c", { read_file: "none.txt" })]);
  world.files.set("work/a/out.json", '{"n": 1}').set("big.txt", "x".repeat(1_048_576 + 9));
  world.ends("a", ran("not this")).ends("b", ran("")).ends("c", ran("said"));
  assert.deepEqual([world.record("a")["output"], world.record("a")["stdout"]], [{ n: 1 }, "not this"]);
  assert.equal(world.record("b")["output"], `${"x".repeat(1_048_576)}\n…[truncated 9 bytes]…`);
  assert.equal(world.record("b")["truncated"], true);
  const { status, error_class, error, stdout } = world.record("c");
  assert.deepEqual([status, error_class, error, stdout], ["failed", "inputs", "read_file 'none.txt' is missing (no file in the run directory)", "said"]);
});

test("a command that does not do what was expected fails its step, and the class says how", () => {
  const cases: readonly (readonly [JsonObject, CommandEnd | undefined | { readonly lost: string }, string, RegExp])[] = [
    [{}, ran("so far", { exit: 3 }), "precondition", /^exec exit_code 3 not in expect_exit \[0\]: '\/bin\/sh'$/u],
    [{ expect_exit: [1, 2] }, ran(""), "precondition", /exit_code 0 not in expect_exit \[1, 2\]/u],
    [{}, ran("", { exit: -9 }), "precondition", /exit_code -9 not in/u],
    [{ timeout: 2 }, ran("so far", { exit: -9, timedOut: true }), "timeout", /^exec timed out after 2s: '\/bin\/sh'$/u],
    [{ parse: "json" }, ran("no json"), "schema", /^parse:json failed: /u],
    [{ parse: "json" }, ran(""), "schema", /^parse:json failed: /u],
    [{}, { kind: "unstartable", why: "ENOENT" }, "spawn", /^exec spawn failed for '\/bin\/sh': ENOENT$/u],
    [{}, { kind: "refused", why: "nobody approved it" }, "precondition", /^nobody approved it$/u],
    [{}, undefined, "spawn", /does not say what became/u],
    [{}, { lost: "its driver died three times" }, "crashed", /its driver died three times/u],
  ];
  for (const [more, end, errorClass, error] of cases) {
    const world = new World([exec("a", more), agent("b", { after: ["a"] })]).ends("a", end);
    const record = world.record("a");
    assert.deepEqual([record["status"], record["error_class"]], ["failed", errorClass], JSON.stringify(record));
    assert.match(String(record["error"]), error);
    assert.equal("stdout" in record, end !== undefined && "kind" in end && end.kind === "ran", "a command that ran leaves what it printed, and no other does");
    assert.equal(want(world.run).prompts.length, 0, "the step after it ran");
  }
  assert.equal(new World([exec("a", { expect_exit: [1, 2] })]).ends("a", ran("", { exit: 2 })).record("a")["status"], "done");
});

test("a view shows a command at work since when and until when", () => {
  const world = new World([exec("a", { timeout: 5 }), exec("b", { after: ["a"] })]);
  const a = world.step("a");
  assert.ok(a.state === "running" && a.dueAtMs === a.startedAtMs + 5000, JSON.stringify(a));
  assert.deepEqual(world.step("b").state === "pending" && (world.step("b") as { waitsFor: unknown }).waitsFor, ["a"]);
  world.ends("a", ran("", { exit: 1 }));
  const over = world.step("a");
  assert.ok(over.state === "failed" && over.startedAtMs === a.startedAtMs && over.endedAtMs !== undefined);
  assert.deepEqual(view(world.run).notices.map(({ kind }) => kind), ["end"]);
});

test("a killed command fails its step and nothing else, and one that had not started never does", () => {
  const world = new World([exec("a"), exec("b"), exec("c", { after: ["b"] })]);
  assert.deepEqual(world.tell({ do: "kill", step: "a" }), { step: "a", ended: [{ step: "a" }], revision: 0 });
  assert.deepEqual([world.record("a")["error_class"], world.atWork], ["killed", ["b"]]);
  world.tell({ do: "kill", step: "c" });
  world.ends("b", ran(""));
  assert.deepEqual([world.step("c").state, view(world.run).state], ["failed", "over"]);
  const gate = new World([{ id: "g", type: "gate", question: "go?" }]).tell({ do: "kill", step: "g" });
  assert.ok("refused" in gate && gate.refused === "no_agent" && /only an agent or a command can be killed/u.test(gate.why));
});

test("a stopped run wants no command, and an amendment starts the one that was cut off again", () => {
  const world = new World([exec("a"), exec("b", { after: ["a"] })]).ends("a", ran("one"));
  assert.deepEqual(world.tell({ do: "stop" }), { ended: [{ step: "b" }], revision: 0 });
  assert.deepEqual([world.atWork, world.step("b").state], [[], "pending"]);
  world.amend(() => {});
  assert.deepEqual(world.probes.map(({ id }) => id), ["b#0@1/exec"]);
});

test("a retry runs a failed command again, and what had been done stands", () => {
  const world = new World([exec("a"), exec("b", { after: ["a"] })]).ends("a", ran("one")).ends("b", ran("", { exit: 1 }));
  assert.deepEqual(world.tell({ do: "retry" }), { again: ["b"], revision: 1 });
  assert.deepEqual(world.probes.map(({ id }) => id), ["b#0@1/exec"]);
  world.ends("b", ran("two"));
  assert.deepEqual([world.record("a")["output"], world.record("b")["output"]], ["one", "two"]);
});

test("an amendment runs a command again when it is another one, and not for its time limit", () => {
  const world = new World([exec("a"), exec("b")]).ends("a", ran("one"));
  const edit = (id: string, more: JsonObject) => (nodes: Record<string, JsonValue>[]): void => { Object.assign(nodes.find((node) => node["id"] === id) ?? {}, more); };
  assert.deepEqual(world.amend(edit("a", { timeout: 9 })), { again: [], changed: ["a"], changedFields: [{ step: "a", fields: ["timeout"] }], keepRunning: ["b"], revision: 1 });
  const edits: readonly (readonly [JsonObject, number])[] = [[{ argv: ["/bin/sh", "-c", "other"] }, 2], [{ stdin: "x" }, 3], [{ env: ["TOKEN"] }, 4]];
  for (const [more, at] of edits) {
    assert.deepEqual(world.amend(edit("b", more)), { again: ["b"], changed: ["b"], changedFields: [{ step: "b", fields: Object.keys(more).sort() }], affected: ["b"], ended: [{ step: "b" }], revision: at }, JSON.stringify(more));
    assert.deepEqual(world.probes.map(({ id }) => id), [`b#0@${String(at)}/exec`]);
  }
});

/** Only a fault takes so long: a command that nobody ends keeps its run going for good. */
const HANGS = { timeout: 20_000 };

class DriverDied extends Error {}

/** A store, and a harness whose commands run until a test or `drive` ends them. */
function driving(nodes: readonly JsonObject[], harness: Partial<Harness> = {}) {
  let stored: string | undefined;
  let give = (_command: Command): void => {};
  const log: string[] = [];
  const ends = new Map<string, (how: CommandEnd) => void>();
  const load = (): Run | undefined => stored === undefined ? undefined : JSON.parse(stored) as Run;
  const save = (run: Run): void => { stored = JSON.stringify(run); };
  const life = (more: Partial<Harness> = {}) => drive({
    load, save, files: { ...NO_FILES, fill: () => {} },
    send: () => ({ said: () => [], end: () => {}, ended: new Promise<RoundEnd>(() => {}) }),
    commands: (take) => { give = take; },
    probe: ({ id, gate, timeoutS }, unwanted) => new Promise((resolve) => {
      log.push(`start ${id} for ${String(timeoutS)}`);
      const gone = (how: CommandEnd): void => { log.push(`gone ${id}`); resolve(result(how)); };
      ends.set(gate, gone);
      // As a process does, it takes a moment to be gone.
      unwanted.addEventListener("abort", () => { log.push(`end ${id}`); setTimeout(() => { gone(ran("", { exit: -9 })); }, 20); });
    }),
    ...harness, ...more,
  }, () => {
    const door = open({ name: "exec", nodes: [...nodes] }, SERVES, { nowMs: Date.now(), draw: () => 0, files: NO_FILES });
    return "run" in door ? door.run : assert.fail(JSON.stringify(door.refused));
  });
  const until = async (met: () => boolean): Promise<void> => {
    for (const from = Date.now(); !met();) {
      assert.ok(Date.now() - from < 10_000, `it never comes: ${log.join("; ")}`);
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  };
  return { life, log, load, save, until, ends: (step: string, how: CommandEnd) => { ends.get(step)?.(how); }, tell: (command: Command) => { give(command); } };
}

test("drive: a killed command is ended and the others go on, and a stopped run comes back when none is left", HANGS, async () => {
  const at = driving([exec("a"), exec("b"), agent("c")]);
  const life = at.life();
  await at.until(() => at.log.length === 2);
  at.tell({ id: "k", do: "kill", step: "a" });
  await at.until(() => at.log.includes("gone a#0/exec"));
  assert.deepEqual(at.log.slice(2), ["end a#0/exec", "gone a#0/exec"]);
  at.tell({ id: "s", do: "stop" });
  assert.equal((await life).result?.verdict, "stopped");
  assert.deepEqual(at.log.slice(4), ["end b#0/exec", "gone b#0/exec"]);
});

test("drive: what a run was told while nobody drove it comes first, so a step that was killed starts no command", HANGS, async () => {
  const at = driving([exec("a"), exec("b")], { commands: (take) => { take({ id: "k", do: "kill", step: "a" }); } });
  const life = at.life();
  await at.until(() => at.log.length > 0);
  at.ends("b", ran("one"));
  assert.equal((await life).result?.verdict, "failed");
  assert.deepEqual(at.log, ["start b#0/exec for 60", "gone b#0/exec"]);
});

test("drive: a command whose driver died is run again from its start, with all of its time, and no two run at once", HANGS, async () => {
  const at = driving([exec("a", { timeout: 9 }), exec("b")]);
  let saves = 0;
  const first = at.life({ save: (run) => { saves += 1; if (saves > 1) throw new DriverDied(); at.save(run); } });
  await at.until(() => at.log.length === 2);
  const startOf = (): number => { const run = at.load(); const a = run && view(run).steps[0]; return a?.state === "running" ? a.startedAtMs : assert.fail(JSON.stringify(a)); };
  const before = startOf();
  await new Promise((resolve) => setTimeout(resolve, 30));
  at.ends("b", ran("one"));
  await assert.rejects(first, DriverDied);
  assert.deepEqual(at.log, ["start a#0/exec for 9", "start b#0/exec for 60", "gone b#0/exec", "end a#0/exec", "gone a#0/exec"], "drive threw, and left a command at work");

  // Nobody stored that `b` had ended, so it runs again too.
  const second = at.life();
  await at.until(() => at.log.length === 7);
  assert.deepEqual(at.log.slice(5), ["start a#0/exec for 9", "start b#0/exec for 60"]);
  at.ends("b", ran("two"));
  await at.until(() => "b" in (at.load()?.wave.records ?? {}));
  assert.ok(startOf() >= before + 30, "it shows the start of the command that is gone");
  at.ends("a", ran("three"));
  const { result: over } = await second;
  const records = over?.records as Readonly<Record<string, { readonly output?: JsonValue }>>;
  assert.deepEqual([over?.verdict, records["a"]?.output, records["b"]?.output], ["done", "three", "two"]);
});

test("drive: the check of a gate that a person has answered is left to run to its end", HANGS, async () => {
  const probes: AbortSignal[] = [];
  const at = driving([{ id: "g", type: "gate", wait: { until_argv: ["/bin/true"] } }], { probe: (_probe, unwanted) => { probes.push(unwanted); return new Promise(() => {}); } });
  const life = at.life();
  await at.until(() => probes.length === 1);
  at.tell({ id: "a", do: "answer", gate: "g", value: "go" });
  assert.equal((await life).result?.verdict, "done");
  assert.equal(probes[0]?.aborted, false);
});
