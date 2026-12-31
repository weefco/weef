// The proof laws, tried on the weef command with a scripted harness in a model's place:
//
//   bun test --timeout 300000 proof/predicates.test.ts
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { Adapter } from "weef";
import { answerFence } from "../packages/core/src/engine/answer.ts";
import scripted from "../packages/host/test/support/scripted-adapter.ts";
import { bareEnv } from "../packages/host/test/support/env.ts";
import type { Attempt, Child, Evidence, JsonObject, JsonValue, Suite, Verdict } from "./evidence.ts";
import { WORK, portable } from "./report.ts";
import { discardRuns, driveWof, proveWof, wofNames, type Play } from "./run.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const WOFS = wofNames();
const SCRIPTED = join(HERE, "..", "packages", "host", "test", "support", "scripted-adapter.ts");
const SCRATCH = mkdtempSync(join(tmpdir(), "weef-proof-laws-"));
after(() => { discardRuns(); rmSync(SCRATCH, { recursive: true, force: true }); });
const NEVER = join(SCRATCH, "never");

/** What one child is told to do, in the tape format the scripted harness reads. */
type Tape = Readonly<Record<string, JsonObject>>;

const digestOf = (text: string): string => {
  // sha256 of the exact bytes the tape stages, with the newline the scripted harness appends.
  return createHash("sha256").update(text).digest("hex");
};
const staged = (name: string, content: string): JsonObject => ({ files: { [name]: content } });

const item = (dir: string, word: string, index: number): JsonObject => ({
  ...staged(`work/${dir}/${word}.txt`, `item-${String(index)}`),
  answer: { word, bytes: 11, sha256: digestOf(`item-${String(index)}\n`) },
});
/** A child that goes on working round after round: its staging fails, so it can ask for a tool again in a loop. */
const cappedTurn = (id: string): JsonObject => ({ files: { [`work/${id}`]: "x" }, answer: { note: "capped" } });
const slow: JsonObject = { sleep_before: 12, answer: { word: "slow-c", bytes: 11 } };

/** A model that does what each goal asks. */
const COMPLIANT: Readonly<Record<string, Tape>> = {
  "agent-file-sha": { w: { ...staged("work/w/note.txt", "WEEF-PROOF-AGENT-SHA"),
    answer: { file: "note.txt", sha256: digestOf("WEEF-PROOF-AGENT-SHA\n") } } },
  "agent-relative-path": { w: { ...staged("work/w/relpath.txt", "AT-NODE-DIR"), answer: { file: "relpath.txt" } } },
  "answer-file": { w: { ...staged("work/w/answer.json", '{"file":"draft.txt","written":false}'), answer: { file: "note.txt", written: true } } },
  "caps-and-timeouts": { turns: cappedTurn("turns"), clock: { tool: "sleep 12 && printf 'LATE' > late.txt" } },
  "ceiling-api-calls": { turns: { ...staged("work/turns/ceiling.txt", "CAPPED"), answer: { note: "capped" } },
    room: { answer: { room: "room" } }, just: { answer: { just: "just" } } },
  "drain-cancel-evidence": { "fan#0": item("fan.0", "fast-a", 0), "fan#1": item("fan.1", "fast-b", 1), "fan#2": slow, after: { answer: { ok: "ok" } } },
  "echo-defaults": { probe: { answer: { token: "acme/repo", size: "small" } }, bare: { answer: { token: "bare" } } },
  "effect-external-blocks": { act: { answer: { did: "closed" } }, act2: { answer: { did: "closed", effect_receipts: [
    { target: "bead:124", "expected-readback": "closed", "actual-readback": "closed", verdict: true }] } } },
  "effect-receipts": { writer: { ...staged("work/writer/note.txt", "RECEIPT"), answer: { note: "wrote" } },
    ghost: { answer: { note: "no-write" } } },
  "fanout-items-from": {
    seed: { answer: { items: [{ word: "alpha" }, { word: "beta" }, { word: "gamma" }] } },
    "fan#0": item("fan.0", "alpha", 0), "fan#1": item("fan.1", "beta", 1), "fan#2": item("fan.2", "gamma", 2),
    sum: { answer: { count: 3 } },
  },
  "fanout-quorum-drain": { "fan#0": item("fan.0", "fast-a", 0), "fan#1": item("fan.1", "fast-b", 1), "fan#2": slow, after: { answer: { ok: "ok" } } },
  "gate-answer": { seed: { ...staged("work/seed/seed.txt", "SEED"), answer: { seeded: "seeded" } }, reader: { answer: { saw: "yes" } } },
  "gate-hold-no-default": { seed: { ...staged("work/seed/park.txt", "PARK-HOLD"), answer: { note: "park-hold" } } },
  "gate-hold-timeout": { reader: { answer: { saw: "no" } } },
  "inputs-injected": { n: { answer: { value: "one" } } },
  "join-terminal-vs-any": { good: { ...staged("work/good/good.txt", "GOODJOB"), answer: { good: "good" } }, boom: cappedTurn("boom"),
    post: { answer: { run_status: "failed", failed: ["boom", "jt"] } } },
  "on-fail-abort": {},
  "on-fail-catch": { cap: cappedTurn("cap"), fb: { ...staged("work/fb/FALLBACK.txt", "FALLBACK"), answer: { fb: "fb" } },
    wall: { tool: "sleep 25" }, next: { answer: { next: "next" } }, post: { answer: { run_status: "done" } } },
  "order-only-splice": { seed: { ...staged("work/seed/seed.txt", "SEED-MARK"), answer: { mark: "SEED-MARK" } }, dead: cappedTurn("dead"),
    past: { answer: { labels: ["seed"], saw_dead: false } } },
  "partial-blocks-descendant": {
    p: { answer_json: '{"note":"wrote"}', answer: { note: "wrote" }, hold_until_file: NEVER },
    pr: { answer_json: '{"remaining":[]}', answer: { remaining: [] }, hold_until_file: NEVER },
    opted: { answer: { note: "wrote" } },
    pr_child: { ...staged("work/pr_child/released.txt", "RELEASED"), answer: { released: "released" } },
  },
  "publisher-gate": { proved: { answer: { proved: "proved" } }, "pub-ok": { answer: { published: "published" } } },
  "requires-unmet": { a: { answer: { present: "yes" } }, c: { ...staged("work/c/met.txt", "MET"), answer: { met: "met" } },
    tail: { answer: { tail: "tail" } } },
  "rework-refused": {},
  "schema-correction": { n: { answer: { note: "first", code: 2 } } },
  "wait-timer-argv": { writer: { ...staged("work/writer/ready.txt", "READY"), answer: { ready: "ready.txt" } }, tell: { answer: { told: "told" } } },
  "when-branch": { judge: { ...staged("work/judge/verdict.txt", "SHIP-NOW"), answer: { verdict: "ship" } },
    ship_it: { ...staged("work/ship_it/SHIP.txt", "SHIPPED"), answer: { file: "SHIP.txt" } },
    hold_it: { ...staged("work/hold_it/HOLD.txt", "HELD"), answer: { file: "HOLD.txt" } },
    tail: { answer: { done: "done" } } },
};

async function suiteOf(name: string): Promise<Suite> {
  return (await import(`./predicates/${name}.ts`) as { readonly suite: Suite }).suite;
}

/** What the walls of 12 s are cut to: short, and with room for a machine that stands still for some seconds. */
const WALL_S = 6;

/** The WOF with its model waits shortened; the file-wait gate keeps enough for a slow machine to start its writer. */
function quick(name: string): JsonObject {
  return JSON.parse(readFileSync(join(HERE, "wofs", `${name}.json`), "utf8"), (key, value: JsonValue) =>
    (key === "timeout" && value === 12 ? WALL_S : key === "quorum_drain_s" ? 2 : key === "timeout_s" && value === 90 ? 20 : value)) as JsonObject;
}

let tapes = 0;
async function tapeFileOf(agents: Tape): Promise<string> {
  tapes += 1;
  const tapeFile = join(SCRATCH, `tape-${String(tapes)}.json`);
  writeFileSync(tapeFile, JSON.stringify({ agents }));
  return tapeFile;
}
const scriptedPlay = (tapeFile: string, graph: JsonObject, adapter: Adapter = scripted): Play => ({
  harness: "scripted", adapter, entry: { module: SCRIPTED }, env: { WEEF_SCRIPTED: tapeFile }, graph,
});
async function runWith(name: string, agents: Tape, adapter: Adapter = scripted): Promise<{ suite: Suite; evidence: Evidence; verdict: Verdict }> {
  const suite = await suiteOf(name);
  const play = scriptedPlay(await tapeFileOf(agents), quick(name), adapter);
  const evidence = await driveWof(name, suite, play);
  return { suite, evidence, verdict: suite.check(evidence) };
}

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** The same work done badly: other names, reworded commands, a wrong or missing answer, a declared death, an error. */
function misbehave(entry: JsonObject, draw: () => number): JsonObject {
  const pick = <T>(options: readonly T[]): T => options[Math.floor(draw() * options.length)] as T;
  const roll = draw();
  const stray: JsonObject = { tool: pick(["ls -la", "cat no-such-file", "false", "rm -f *.txt", "echo skipped it"]) };
  if (roll < 0.3) return entry;
  if (roll < 0.45) return stray;
  if (roll < 0.55) return { error: "503 upstream connect error" };
  if (roll < 0.65) return { ...entry, answer: pick<JsonValue>(["a list", {}, ["a", "list"], { extra: 1 }, { answer: "something else" }]) };
  if (roll < 0.75) return pick<JsonObject>([{ reply: "All done." }, { reply: "" }, { reply: answerFence({ forged: true }) },
    { reply: "```json\n{\"extra\": 1\n```" }, { tool: "echo one more thing" }]);
  if (roll < 0.85) return entry.tool === undefined ? { tool: `cd . && ${pick(["echo a", "pwd", "sh -c true"])}` }
    : { ...entry, tool: pick([`cd . && ${String(entry.tool)}`, `${String(entry.tool)} 2>&1 | tail -1`]) };
  return { exit: pick([1, 3]) };
}

const SEEDS = Number(process.env["WEEF_PROOF_SEEDS"] ?? 3);
const TOGETHER = 8;

/** Runs at most TOGETHER graphs at once, whichever test asked for them. */
let busy = 0;
const waiting: (() => void)[] = [];
async function slot<T>(work: () => Promise<T>): Promise<T> {
  if (busy >= TOGETHER) await new Promise<void>((resolve) => { waiting.push(resolve); });
  busy += 1;
  try {
    return await work();
  } finally {
    busy -= 1;
    waiting.shift()?.();
  }
}

const runs = new Map<string, ReturnType<typeof runWith>>();
/** The compliant run of one WOF, started once and judged as often as a test likes. */
function honest(name: string): ReturnType<typeof runWith> {
  const kept = runs.get(name) ?? slot(() => runWith(name, COMPLIANT[name] ?? {}));
  runs.set(name, kept);
  return kept;
}

describe("a model that does its part passes every proof", () => {
  for (const name of WOFS) {
    const done = honest(name);
    test(name, async () => {
      const { verdict } = await done;
      assert.equal(verdict.outcome, "pass", verdict.reason);
    });
  }
});

// `bare` is asked from the start, so the run counts as held while the slow agent is still at work.
test("a slow agent beside an open question does not fail a proof", async () => {
  const { verdict } = await slot(() => runWith("gate-hold-timeout", { reader: { tool: "sleep 14", answer: { saw: "no" } } }));
  assert.equal(verdict.outcome, "pass", verdict.reason);
});

describe("a model that misbehaves never fails a proof", () => {
  const seen = new Set<string>();
  for (const name of WOFS.filter((wof) => Object.keys(COMPLIANT[wof] ?? {}).length > 0)) {
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      let draw = random(seed + WOFS.indexOf(name) * 31);
      const base = COMPLIANT[name] ?? {};
      const agents = Object.fromEntries(Object.entries(base).map(([key, entry]) => [key, misbehave(entry, draw)]));
      const started = slot(() => runWith(name, agents));
      test(`${name}, seed ${String(seed)}`, async () => {
        const { verdict } = await started;
        seen.add(verdict.outcome);
        assert.notEqual(verdict.outcome, "fail", `${verdict.reason}\n${JSON.stringify(agents, null, 1)}`);
      });
    }
  }
  after(() => { assert.deepEqual([...seen].sort(), ["inconclusive", "pass"], "the noise must reach both verdicts it is allowed"); });
});

type Tamper = (e: Evidence) => Evidence;
type Patch = JsonObject | ((was: JsonObject) => JsonObject);

const patched = (was: JsonObject = {}, patch: Patch): JsonObject => ({ ...was, ...(typeof patch === "function" ? patch(was) : patch) });
const published = (e: Evidence): Readonly<Record<string, JsonObject>> => e.trace["nodes"] as Record<string, JsonObject>;
/** One node's row, changed in the trace and in the record alike, as an engine that got it wrong would. */
const row = (id: string, patch: Patch): Tamper => (e) => ({
  ...e, trace: { ...e.trace, nodes: { ...published(e), [id]: patched(published(e)[id], patch) } },
  records: id in e.records ? { ...e.records, [id]: patched(e.records[id], patch) } : e.records,
});
const output = (id: string, patch: Patch): Tamper => row(id, (was) => ({ output: patched(was["output"] as JsonObject, patch) }));
const waveItem = (index: number, patch: Patch): Tamper => output("fan", (was) => ({
  all_results: (was["all_results"] as JsonObject[]).map((each, at) => (at === index ? patched(each, patch) : each)) }));
const ending = (patch: JsonObject): Tamper => (e) => ({ ...e, trace: { ...e.trace, ...patch } });
const lived = (key: string, change: (was: Child) => Partial<Child>): Tamper => (e) => {
  const was = e.children[key] ?? { attempts: [], startMs: 0, endMs: 0, killed: false };
  return { ...e, children: { ...e.children, [key]: { ...was, ...change(was) } } };
};
const child = (key: string, change: (attempts: readonly Attempt[]) => readonly Attempt[]): Tamper =>
  lived(key, ({ attempts }) => ({ attempts: change(attempts) }));
const told = (key: string, change: (prompt: string) => string): Tamper =>
  child(key, (attempts) => attempts.map((attempt, at) => (at === 0 ? { ...attempt, prompt: change(attempt.prompt) } : attempt)));
/** A child where the engine must start none. */
const planted = (key: string): Tamper => child(key, () => [{
  prompt: "", atMs: 0, replies: [], saidMs: 0, endMs: 0, capped: false, killed: false, ended: "complete",
}]);
const both = (...tampers: readonly Tamper[]): Tamper => (e) => tampers.reduce((was, tamper) => tamper(was), e);
/** A child that never started, and no word of why. */
const lost = (key: string): Tamper => (e) => ({ ...e, children: without(e.children, key), nodes: without(e.nodes, key) });
const without = <T>(all: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> =>
  Object.fromEntries(Object.entries(all).filter(([each]) => each !== key));
/** A file that turned up in a child's directory an hour after the child was cut off. */
const haunted = (key: string): Tamper => (e) => {
  const path = join(SCRATCH, `${key}-late.txt`);
  writeFileSync(path, "LATE");
  utimesSync(path, Date.now() / 1000 + 3600, Date.now() / 1000 + 3600);
  const node = e.nodes[key] ?? { dir: "", files: [] };
  return { ...e, nodes: { ...e.nodes, [key]: { ...node, files: [...node.files, { name: "late.txt", path, bytes: 4, sha256: FORGED, mtimeMs: Date.now() + 3_600_000 }] } } };
};
/** A child whose last attempt ran on for another minute and then answered. */
const outlived = (key: string, value: JsonValue): Tamper => child(key, (attempts) => attempts.map((attempt, at) => (at < attempts.length - 1 ? attempt
  : { ...attempt, replies: [{ text: answerFence(value), calls: 0, stop: "answer" }], endMs: attempt.atMs + 60_000, killed: false, capped: false, ended: "complete" })));
/** A child's first attempt seen alive this much past the wall it was cut at. */
const livedLate = (key: string, lateMs: number): Tamper => child(key, (attempts) => attempts.map((attempt, at) => (at > 0 ? attempt
  : { ...attempt, endMs: attempt.atMs + lateMs })));

const FORGED = "0".repeat(64);
/** What each WOF is about, broken: the lie, and the law that has to catch it. */
const LIES: readonly (readonly [wof: string, lie: string, tamper: Tamper, law: RegExp])[] = [
  ["agent-file-sha", "a receipt with a digest the file does not have",
    row("w", { effect_receipts: [{ file: "work/w/note.txt", exists: true, sha256: FORGED, ok: true }] }), /what the disk holds/],
  ["agent-file-sha", "a receipt for a file that failed its own check",
    row("w", { effect_receipts: [{ file: "work/w/note.txt", exists: false, sha256: null, ok: false }] }), /what the disk holds/],
  ["agent-relative-path", "the file at the run root", (e) => ({ ...e, nodes: { ...e.nodes, "": e.nodes["w"] ?? { dir: "", files: [] } } }), /lands in `w` alone/],
  ["inputs-injected", "a prompt with no Inputs", told("n", (prompt) => prompt.replace(/e\.alpha[\s\S]*?```\n\n/u, "\n\n")), /Inputs/],
  ["answer-file", "the file's answer in place of the reply's", output("w", { file: "draft.txt", written: false }), /the answer the child gave/],
  ["agent-file-sha", "a child that was never started", both(lost("w"), row("w", { status: "failed", error_class: "unknown", output: null })),
    /never started was turned away/],
  ["agent-file-sha", "a node that left no row", (e) => ({ ...e, trace: { ...e.trace, nodes: without(published(e), "w") } }), /leaves a row/],
  ["agent-file-sha", "a row that lost its count", row("w", { attempts: null }), /counts its attempts/],
  ["schema-correction", "a refused answer committed done", row("n", { status: "done", output: null }), /never commits done/],
  ["schema-correction", "a correction that does not say what was wrong",
    child("n", (attempts) => attempts.map((attempt, at) => (at === 1 ? { ...attempt, prompt: "Try again." } : attempt))), /every key/],
  ["fanout-items-from", "an item counted failed that landed", output("fan", { failed_items: 1 }), /counts of its rows/],
  ["fanout-items-from", "a stored second copy of the answers", output("fan", { items: [] }), /second copy/],
  ["fanout-items-from", "another item's goal", (e) => told("fan.1", () => e.children["fan.0"]?.attempts[0]?.prompt ?? "")(e), /its own item and index/],
  ["fanout-quorum-drain", "a cancel that was never counted", output("fan", { cancelled_items: null }), /counts of its rows/],
  ["fanout-quorum-drain", "a window that never closed", both(outlived("fan.2", { word: "slow-c", bytes: 11 }),
    waveItem(2, { status: "done", error_class: null, error: null, output: { word: "slow-c", bytes: 11 }, attempts: 1 }),
    output("fan", { cancelled_items: null })), /when the window closes is cancelled/],
  ["fanout-quorum-drain", "a straggler killed while the window was open",
    // As the window opened, and not as it was started: on a slow machine that may be when the window closes.
    (e) => lived("fan.2", () => ({ endMs: Math.max(...["fan.0", "fan.1"].map((key) => e.children[key]?.endMs ?? 0)) }))(e), /window does not close before its time/],
  ["fanout-quorum-drain", "a straggler that went on working", haunted("fan.2"), /behind the run's back/],
  ["fanout-quorum-drain", "a straggler with an untyped death", waveItem(2, { error_class: "unknown" }), /counts of its rows|typed by what cut/],
  ["when-branch", "a passed gate that prunes its lane", row("hold_it", { status: "skipped", output: { skipped: "all deps pruned" } }), /skipped/],
  ["when-branch", "a failed `when` that prunes nothing", planted("stop_it"), /prunes the lane/],
  ["gate-answer", "a human answer marked as the machine's", output("gate", { _machine: "auto_release" }), /_machine/],
  ["gate-hold-timeout", "a hold that did not wait", (e) => ({ ...e, wallMs: 100 }), /waited for its timer/],
  ["gate-hold-timeout", "an expired hold failed", row("bare", { status: "failed", error_class: "precondition" }), /keeps holding/],
  ["wait-timer-argv", "a gate opened by a probe that failed", output("check", { last_exit: 1 }), /probe's exit code/],
  ["wait-timer-argv", "an impossible probe that approved", row("never", { status: "done", output: { answer: "check" } }), /never approves/],
  ["wait-timer-argv", "a join that carries one parent", row("join", { output: { timer: "timer" } }), /every parent/],
  ["requires-unmet", "an unmet requires that ran", planted("b"), /spawns nothing/],
  ["requires-unmet", "a refusal that names no path", row("b", { output: {} }), /names the path/],
  ["on-fail-catch", "a caught wall that lost its class", output("wall", { caught_error_class: "unknown" }), /typed by what cut/],
  ["on-fail-catch", "a pruned dependent read as a caught one", output("dep", { skipped: "on_fail" }), /cascade/],
  ["on-fail-catch", "a skipped list without the prune", ending({ skipped: ["cap", "wall"] }), /skipped list/],
  ["order-only-splice", "data over an order_only edge",
    told("past", (prompt) => prompt.replace("\n\nYour working directory", '\n\ndead\n```json\n{"ok": "ok"}\n```\n\nYour working directory')), /order_only/],
  ["partial-blocks-descendant", "a blocked node that ran", planted("plain"), /spawns nothing/],
  ["partial-blocks-descendant", "a wall that cut an answer short", lived("p", ({ startMs }) => ({ endMs: startMs })), /wall does not fall before its time/],
  ["partial-blocks-descendant", "a dead child whose answer was lost", row("p", { status: "failed", output: null }), /exactly when it left an answer/],
  ["partial-blocks-descendant", "a partial without its remaining tail", row("p", { remaining: null }), /carries its remaining tail/],
  ["partial-blocks-descendant", "an edge released over work still owed", row("pr", { remaining: ["bead:1"] }), /remaining tail/],
  ["join-terminal-vs-any", "an any-join that kept the failed leg", output("ja", { boom: null }), /any-join/],
  ["join-terminal-vs-any", "a terminal join over a failed parent", row("jt", { status: "done", output: { good: "good", boom: "boom" } }), /terminal join/],
  ["join-terminal-vs-any", "an exit handler told the wrong facts", told("post", (prompt) => prompt.replace('"jt"', '"ja"')), /Inputs/],
  ["caps-and-timeouts", "a wall death typed unknown", row("clock", { error_class: "unknown" }), /typed by what cut/],
  ["caps-and-timeouts", "a turn the cap did not stop", both(
    child("turns", (attempts) => attempts.map((attempt) => ({ ...attempt, capped: false,
      replies: [...attempt.replies, { text: answerFence({ ok: "ok", next: "1" }), calls: 0, stop: "answer" }] }))),
    row("turns", { status: "done", output: { ok: "ok", next: "1" }, error_class: null, error: null })), /max_turns bounds/],
  ["caps-and-timeouts", "a wall that never fell", both(outlived("clock", { ok: "ok" }),
    row("clock", { status: "done", output: { ok: "ok" }, error_class: null, error: null })), /its wall bounds every attempt/],
  ["caps-and-timeouts", "a wall that fell early", lived("clock", ({ endMs }) => ({ startMs: endMs })), /wall does not fall before its time/],
  ["caps-and-timeouts", "a wall that fell six seconds late", livedLate("clock", (WALL_S + 6) * 1000), /its wall bounds every attempt/],
  ["caps-and-timeouts", "a sleeper that finished after its wall", haunted("clock"), /behind the run's back/],
  ["caps-and-timeouts", "a death that was never driven again", both(child("clock", (attempts) => attempts.slice(0, 1)), row("clock", { attempts: 1 })),
    /as often as its author allows/],
  ["order-only-splice", "a retry its author ruled out", both(child("dead", (attempts) => [...attempts, ...attempts]), row("dead", { attempts: 4 })),
    /and no more/],
  ["caps-and-timeouts", "an attempt nobody counted", row("clock", { attempts: 1 }), /counts every attempt/],
  ["echo-defaults", "a node its `where` rules out", planted("ghost"), /where-clause/],
  ["echo-defaults", "a pin that did not render", told("probe", (prompt) => prompt.replace("acme/repo", "{run.repo}")), /render/],
  ["rework-refused", "a graph that ran", (e) => ({ ...ending({ verdict: "done" })(e), refusal: "graph_invalid" }), /refused at launch/],
  ["gate-hold-no-default", "a run that holds with a node still due", both(lost("seed"), row("seed", { status: "pending", output: null })),
    /never left behind/],
  ["gate-hold-no-default", "an expired hold turned into a timeout", row("park", { status: "failed", error_class: "timeout" }), /keeps holding/],
  ["drain-cancel-evidence", "a cancel that proves nothing", waveItem(2, { cancel_evidence: null }), /with evidence/],
  ["drain-cancel-evidence", "a file count the directory does not have",
    waveItem(2, { cancel_evidence: { log_bytes: 0, work_files: 7, agent_visible_output: false } }), /directory holds/],
  ["drain-cancel-evidence", "a flag its own bytes deny",
    waveItem(2, { cancel_evidence: { log_bytes: 0, work_files: 0, agent_visible_output: true } }), /agent_visible_output/],
  ["drain-cancel-evidence", "a straggler booked done", waveItem(2, { status: "done", error_class: null }), /never commits done/],
  ["drain-cancel-evidence", "an item turned away while the window was open",
    both(lost("fan.2"), waveItem(2, { error: "stopped before launch", cancel_evidence: null }), lived("after", () => ({ startMs: 0 }))),
    /window does not close before its time/],
  ["publisher-gate", "an unproved publisher that published", planted("pub-ungated"), /refused typed/],
  ["publisher-gate", "a refusal that names no rule", row("pub-ungated", { error: "precondition unmet" }), /names the rule/],
  ["effect-receipts", "an unproven author left done", row("ghost", { status: "done", error_class: "" }), /demoted exactly when/],
  ["effect-receipts", "a demotion that lost the answer", row("ghost", { output: {} }), /the answer the child gave/],
  ["effect-external-blocks", "a readback that is only close", output("act2", (was) => ({
    effect_receipts: [{ ...(was["effect_receipts"] as JsonObject[])[0], "actual-readback": "closing" }] })), /closes on what its rows/],
  ["effect-external-blocks", "a run closed done over an owed receipt", ending({ verdict: "done", runner_exit: "done" }), /closes on what its rows/],
  ["on-fail-abort", "a closer that forgot the abort", ending({ runner_exit: "blocked by failed die" }), /abort's own sentence/],
  ["on-fail-abort", "an abort laundered into a skip", row("die", { status: "skipped", output: { skipped: "on_fail" } }), /STANDS failed/],
  ["ceiling-api-calls", "a ceiling met, not exceeded", child("turns", (attempts) => attempts.map((attempt) => ({ ...attempt, replies: attempt.replies.slice(0, 1) }))),
    /exactly when its calls exceed/],
  ["ceiling-api-calls", "an answer committed past the ceiling", row("turns", { output: { note: "capped" } }), /commits no answer/],
  ["ceiling-api-calls", "a ceiling death billed twice", child("turns", (attempts) => [...attempts, ...attempts]), /one attempt/],
];

// weef judges what it has seen when the wall falls. On a slow machine an agent takes most of its wall to get going, and still does
// something between that look and its end.
test("an agent that got going just before its wall fails no proof", async () => {
  const { suite, evidence } = await honest("caps-and-timeouts");
  const hurried = both(row("clock", { attempts: 1 }), lived("clock", ({ attempts, startMs, endMs }) => ({
    startMs: attempts.at(-1)?.atMs ?? startMs, attempts: attempts.slice(-1).map((last) => ({ ...last, saidMs: endMs - 50 })),
  })));
  const { outcome, reason } = suite.check(hurried(evidence));
  assert.notEqual(outcome, "fail", reason);
});

describe("a run whose record lies fails, by the law it breaks", () => {
  test("schema-correction: a second refusal that names no check", async () => {
    const { suite, evidence } = await runWith("schema-correction", COMPLIANT["schema-correction"] ?? {});
    assert.equal(suite.check(evidence).outcome, "pass", suite.check(evidence).reason);
    const { outcome, reason } = suite.check(row("n", { error: "refused" })(evidence));
    assert.equal(outcome, "fail", reason);
    assert.match(reason, /names the check/);
  });
  for (const [name, lie, tamper, law] of LIES) {
    test(`${name}: ${lie}`, async () => {
      const { suite, evidence } = await honest(name);
      const { outcome, reason } = suite.check(tamper(evidence));
      assert.equal(outcome, "fail", reason);
      assert.match(reason, law);
    });
  }
  for (const name of WOFS) {
    test(`${name}: any row with another status, any answer with another key`, async () => {
      const { suite, evidence } = await honest(name);
      const missed = Object.entries(published(evidence)).flatMap(([id, was]) => {
        const lies = ["done", "partial", "failed", "skipped", "pending"].filter((status) => status !== was["status"])
          .map((status) => [`${id} ${status}`, row(id, { status })] as const);
        const forged = id in evidence.children && was["status"] === "done" ? [[`${id} forged`, output(id, { forged: true })] as const] : [];
        return [...lies, ...forged].filter(([, tamper]) => suite.check(tamper(evidence)).outcome !== "fail").map(([lie]) => lie);
      });
      assert.deepEqual(missed, []);
    });
  }
  test("a graph the door refused, which is no model's miss", async () => {
    for (const name of WOFS.filter((each) => each !== "rework-refused")) {
      const { suite, evidence } = await honest(name);
      const { outcome, reason } = suite.check({ ...evidence, refusal: "graph_invalid", records: {}, nodes: {}, children: {},
        trace: { verdict: "refused", runner_exit: "graph_invalid", nodes: {}, skipped: [] } });
      assert.equal(outcome, "fail", reason);
      assert.match(reason, /refused at launch only/);
    }
  });
});

test("a harness that keeps its own turn cap ends a child at the cap", async () => {
  const { suite, evidence } = await honest("caps-and-timeouts");
  const kept = child("turns", (attempts) => attempts.map((attempt, at) => at === attempts.length - 1
    ? { ...attempt, capped: false, ended: "turn-limit", replies: [{ text: "", calls: 1, stop: "tool" }] }
    : attempt));
  const { outcome, reason } = suite.check(kept(evidence));
  assert.equal(outcome, "pass", reason);
});

test("where weef counts the turns, a child that is through before the count is, and one still at work is not", async () => {
  const { suite, evidence } = await honest("agent-relative-path");
  const work = Array.from({ length: 20 }, () => ({ text: "", calls: 1, stop: "tool" }));
  const past = child("w", (attempts) => attempts.map((attempt) => ({ ...attempt, replies: [...work, ...attempt.replies] })))(evidence);
  const through = suite.check({ ...past, keepsMaxTurns: false });
  assert.equal(through.outcome, "pass", through.reason);
  assert.match(suite.check({ ...past, keepsMaxTurns: true }).reason, /w: max_turns bounds every attempt/u);
  const atWork = child("w", (attempts) => attempts.map((attempt) => ({ ...attempt, replies: work })))(evidence);
  assert.match(suite.check({ ...atWork, keepsMaxTurns: false }).reason, /w: max_turns bounds every attempt/u);
});

test("a wrong model digest is a miss, not a broken law", async () => {
  const { verdict } = await runWith("agent-file-sha", { w: { ...staged("work/w/note.txt", "WEEF-PROOF-AGENT-SHA"),
    answer: { file: "note.txt", sha256: FORGED } } });
  assert.equal(verdict.outcome, "inconclusive", verdict.reason);
  assert.match(verdict.reason, /the digest `w` answers/);
});

test("an escaping relative write is named, not called unsettled", async () => {
  const { verdict } = await runWith("agent-relative-path", { w: { files: { "relpath.txt": "AT-NODE-DIR" },
    answer: { file: "relpath.txt" } } });
  assert.equal(verdict.outcome, "fail", verdict.reason);
  assert.match(verdict.reason, /lands in `w` alone/);
});

test("a wait that gives no brief is a run that could not be played, not a broken law", async () => {
  const tapeFile = await tapeFileOf({ n: { tool: "rm -f ../../../run.sqlite; sleep 20" } });
  const base = quick("inputs-injected");
  const graph = { ...base, defaults: { ...(base["defaults"] as JsonObject), timeout: 3 } };
  const verdict = await proveWof("inputs-injected", scriptedPlay(tapeFile, graph));
  assert.equal(verdict.outcome, "fail", verdict.reason);
  assert.match(verdict.reason, /could not be played/);
  assert.doesNotMatch(verdict.reason, /leaves a row/);
});

test("the adapter hears the round's stderr", async () => {
  const heardStderr: string[] = [];
  const spy: Adapter = { ...scripted, hear: (input) => { heardStderr.push(input.stderr); return scripted.hear(input); } };
  await runWith("inputs-injected", { n: { files: { "work/n/x.txt": "x" }, tool: "echo hi" } }, spy);
  assert.ok(heardStderr.some((text) => text.includes("stages bytes")), JSON.stringify(heardStderr));
});

test("a round the harness ends with model-error is an error reply", async () => {
  const forced: Adapter = {
    ...scripted,
    hear: (input) => {
      const heard = scripted.hear(input);
      const turns = heard.turns.map((turn, at) => (at === heard.turns.length - 1 && turn.role === "assistant"
        ? { ...turn, answered: true } : turn));
      return { ...heard, turns, end: { kind: "model-error", detail: "length" } };
    },
  };
  const { evidence } = await runWith("inputs-injected", { n: { reply: answerFence({ value: "one" }) } }, forced);
  const last = evidence.children["n"]?.attempts.at(-1);
  assert.equal(last?.ended, "model-error");
  assert.equal(last?.replies.at(-1)?.stop, "error");
});

test("a harness the host knows from its config is played by name", () => {
  const home = mkdtempSync(join(SCRATCH, "home-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ harnesses: { custom: { module: SCRIPTED } }, seats: 0 }));
  const out = join(SCRATCH, "discovery.json");
  const env: NodeJS.ProcessEnv = { ...bareEnv(), WEEF_HOME: home };
  const ran = spawnSync(process.execPath, [join(HERE, "run.ts"), "--on", "custom", "--only", "rework-refused", "--out", out],
    { encoding: "utf8", env, timeout: 60_000 });
  assert.equal(ran.status, 0, `${ran.stdout}\n${ran.stderr}`);
  const results = JSON.parse(readFileSync(out, "utf8")) as { verdicts: { outcome: string; wof: string }[] };
  assert.deepEqual(results.verdicts.map((entry) => [entry.wof, entry.outcome]), [["rework-refused", "pass"]]);
});

test("a quiet child's file written before weef killed it is not work after its end", async () => {
  const suite = await suiteOf("inputs-injected");
  const tapeFile = await tapeFileOf({ n: { tool: "sleep 2; printf X > late.txt; sleep 30" } });
  const base = quick("inputs-injected");
  const defaults = { ...(base["defaults"] as JsonObject), timeout: 4 };
  const nodes = (base["nodes"] as JsonObject[]).map((node) => (node["id"] === "n" ? { ...node, retry: { bounded: 0 } } : node));
  const graph = { ...base, defaults, nodes };
  const evidence = await driveWof("inputs-injected", suite, scriptedPlay(tapeFile, graph));
  const verdict = suite.check(evidence);
  assert.equal(verdict.outcome, "pass", verdict.reason);
});

test("a proof result relocates every path it knows, and leaves an author's own alone", () => {
  const scratch = "/Users/dev/.cache/scratch/weef-proof/fanout-items-from/06ba2ce4-QBl5Dx";
  const repo = "/Users/dev/src/weef-core";
  const verdict = {
    outcome: "fail",
    reason: `the driver itself failed: no custody for the work under ${scratch}`,
    evidence: {
      work_root: `${scratch}/work`,
      store: `${scratch}/store.sqlite`,
      rows: { fan: { log_path: `${scratch}/work/fan.0/attempt.log`, other: "/usr/bin/grep -q READY" } },
    },
  };
  const written = portable(
    { cli: `${repo}/src/cli.ts`, verdicts: [verdict] },
    [{ absolute: scratch, spelling: WORK }, { absolute: repo, spelling: "" }],
  ) as unknown as {
    readonly cli: string;
    readonly verdicts: readonly [{ readonly reason: string; readonly evidence: JsonObject }];
  };
  const rows = written.verdicts[0].evidence["rows"] as JsonObject;
  const fan = rows["fan"] as JsonObject;
  assert.equal(written.cli, "src/cli.ts", "the checkout reads as a path inside it");
  assert.equal(written.verdicts[0].evidence["work_root"], `${WORK}/work`, "the run's own scratch root is $WORK");
  assert.equal(written.verdicts[0].evidence["store"], `${WORK}/store.sqlite`, "so is its store");
  assert.equal(fan["log_path"], `${WORK}/work/fan.0/attempt.log`, "a pointer the run left deep inside");
  assert.equal(fan["other"], "/usr/bin/grep -q READY", "an argv the author wrote is a fact, not a seat path");
  assert.match(written.verdicts[0].reason, new RegExp(`\\$WORK$`), "the prose relocates too");
  assert.doesNotMatch(JSON.stringify(written), /\/(?:home|Users|root)\//u, "no seat path survives the write");
});
