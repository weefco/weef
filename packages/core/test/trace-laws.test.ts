import assert from "node:assert/strict";
import test from "node:test";
import { answerFence } from "../src/engine/answer.ts";
import { graphErrorRow } from "../src/grammar/errors.ts";
import { validate } from "../src/grammar/validate.ts";
import { hostEnv } from "../src/launcher-env.ts";
import { next, open, trace, want, type Host, type Round, type Run, type Turn } from "../src/index.ts";
import type { JsonObject, JsonValue } from "../src/grammar/types.ts";
import type { MutableJsonObject } from "../src/json.ts";
import { FP_RULE_VERSION } from "../src/engine/fingerprint.ts";
import {
  exitRecordTraceFields, recordTraceFields, recordWireDoc, type NodeRecord, type NodeStatus, type ReadStatus,
} from "../src/engine/state.ts";

import { NO_FILES } from "./support/simulate.ts";

/** Names weef uses for its own bookkeeping, used here as the author's own words. */
const AUTHOR: JsonObject = {
  _def: "author", attempt: 4, fp_rule_version: 9, served_model: "mine", served_provider: "home", waited_s: 11, note: "kept",
};

const GRAPH: JsonObject = {
  name: "printed",
  nodes: [
    { id: "s", type: "echo", output: { served_model: "author", waited_s: 11 } },
    { id: "a", type: "agent", after: ["s"], goal: "answer" },
    { id: "timer", type: "gate", wait: { wait_s: 5 } },
    { id: "fan", type: "agent", after: ["s"], goal: "do {item}", fanout: { goal: "do {item}", items: ["p"] } },
    { id: "fold", type: "agent", after: ["fan"], goal: "fold {item}", consolidate: { from: "fan", batch: 2 } },
    { id: "j", type: "join", after: ["timer", "a", "fan", "fold"],
      keys: { waited_s: "timer.waited_s", gate: "timer", answer: "a", fan: "fan", fold: "fold" } },
  ],
  result: "j",
};

function printed(): JsonObject {
  let nowMs = 1_000_000;
  const host = (): Host => ({ nowMs, draw: () => 0, files: NO_FILES });
  const door = open(GRAPH, { env: hostEnv(), model: { provider: "test", modelId: "test" }, runDir: "/run" }, host());
  assert.ok("run" in door, JSON.stringify(door));
  let run: Run = door.run;
  const rounds: Record<string, Round> = {};
  const sent = new Set<string>();
  for (let pass = 0; pass < 60 && run.ended === undefined; pass += 1) {
    const wanted = want(run);
    for (const prompt of wanted.prompts) {
      if (sent.has(prompt.id)) continue;
      sent.add(prompt.id);
      const key = prompt.key.replace(/#0$/u, "");
      const answer = key === "a" ? AUTHOR : key === "fan" ? { served_model: "agent-word", kept: "row" }
        : key === "fold" ? { folded: true } : { raw: 1 };
      const turns: Turn[] = [
        { role: "user", parts: [{ kind: "text", text: prompt.text }], answered: true, inputTokens: 0 },
        { role: "assistant", parts: [{ kind: "text", text: answerFence(answer) }], answered: true, inputTokens: 0,
          provider: "home", modelId: "served-model" },
      ];
      rounds[prompt.id] = { state: "ended", turns, endedAtMs: nowMs };
    }
    const wakeAtMs = wanted.wakeAtMs;
    nowMs = Math.max(nowMs + 1, wakeAtMs === undefined ? nowMs + 1 : wakeAtMs + 1);
    run = next(run, { rounds }, host());
  }
  const shown = trace(run);
  assert.ok(shown !== undefined, "the run ended with a trace");
  return shown;
}

test("a step's own fields are its own, and of weef's bookkeeping only a join's named ask is printed", () => {
  const shown = printed();
  const nodes = shown["nodes"] as Record<string, JsonObject>;
  const output = (id: string): JsonObject => nodes[id]?.["output"] as JsonObject;

  assert.deepEqual(output("s"), { served_model: "author", waited_s: 11 }, "an echo's answer is printed whole");
  assert.deepEqual(output("a"), AUTHOR, "an agent's answer keeps every name weef also uses");

  const timer = { answer: "timer", _machine: true };
  assert.deepEqual(output("timer"), timer, "a gate's own stamp, wait and attempt are left out");
  assert.deepEqual((output("fan")["all_results"] as JsonObject[])[0], {
    status: "done", item: "p", output: { kept: "row", served_model: "agent-word" },
  }, "a fan row drops its route and attempts, never what the item answered");
  assert.deepEqual(((output("fold")["batches"] as JsonObject[])[0] ?? {})["served_model"], undefined,
    "a consolidate batch row drops its route");
  assert.deepEqual(Object.keys((output("fold")["batches"] as JsonObject[])[0] ?? {}).sort(),
    ["batch", "error_class", "items", "status"]);

  const joined = output("j");
  assert.equal(joined["waited_s"], 5, "a join prints the field it asks for by name");
  assert.deepEqual(joined["gate"], timer, "a join holds the gate as the gate prints");
  assert.deepEqual(joined["answer"], AUTHOR);
  assert.deepEqual(joined["fan"], output("fan"));
  assert.deepEqual(joined["fold"], output("fold"));
  assert.deepEqual(shown["result"], { node: "j", status: "done", output: joined });
});

const env = hostEnv();

test("a refusal row names its node, its field and its message; a graph-level row says graph, never None", () => {
  const rejected = validate({ name: "t", nodes: [{ id: "a", type: "echo", output: "x", bogus: 1 }] }, env);
  assert.ok(!rejected.ok, "the unknown key is refused");
  assert.match(graphErrorRow(rejected.errors[0]), /^node a: bogus: unknown key for a node of type echo/u);

  const graphLevel = validate({ name: "t", defaults: [], nodes: [{ id: "a", type: "echo", output: "x" }] }, env);
  assert.ok(!graphLevel.ok, "a wrong defaults is refused");
  assert.equal(graphErrorRow(graphLevel.errors[0]), "graph: defaults: defaults must be an object");

  const advisory = validate({ name: "t", nodes: [{ id: "a", type: "agent", goal: "g", shape: "build", max_turns: 3 }] }, env);
  assert.ok(advisory.ok, "a low max_turns is only an advisory");
  const rows = advisory.warnings.map((warning) => typeof warning === "string" ? warning : graphErrorRow(warning));
  assert.match(rows[0] ?? "", /^node a: max_turns: max_turns 3 is below shape 'build' p95 budget 65;/u);
  const all = [...(rejected.ok ? [] : rejected.errors.map(graphErrorRow)),
    ...(graphLevel.ok ? [] : graphLevel.errors.map(graphErrorRow)), ...rows].join("\n");
  assert.doesNotMatch(all, /None/u);
});

// `recordTraceFields` and `exitRecordTraceFields` are the record's shown half; HIDDEN names the rest.
const STAMP = { efp: "0f1e2d3c4b5a6978", fpRuleVersion: FP_RULE_VERSION };
const RECEIPT = { file: "/run/a.txt", exists: true, bytes: 12, sha256: "0f1e2d3c4b5a6978", ok: true };
const RAN = { exit_code: 0, duration_ms: 5, stdout_bytes: 2, stderr_bytes: 0, truncated: false, stdout: "ok", stderr: "",
  stdout_tail: "ok", stderr_tail: "" };

/** The mapped type strikes the `?`, so a field added to an arm — or a fifth status — stops the fixture compiling until it places it. */
type FullArm<T extends NodeRecord> = T extends unknown ? { readonly [K in keyof T]-?: T[K] } : never;
type EveryArm = { readonly [S in NodeStatus]: FullArm<Extract<NodeRecord, { readonly status: S }>> };

const EVERY_FIELD: EveryArm = {
  done: { status: "done", output: { ok: true }, ...STAMP, errorClass: "timeout", error: "timeout after 3s",
    attempts: 1, resumed: 1, spend: 12, effectReceipts: [RECEIPT], served_model: "example-model", served_provider: "home", ran: RAN },
  partial: { status: "partial",
    output: { all_results: [{ item: "a", status: "done", output: { item: "a" }, remaining: [] }] },
    harvest: { declaredStatus: "PARTIAL" }, remaining: [{ item: "b" }], ...STAMP, errorClass: "cancelled",
    error: "cancelled: quorum already met", attempts: 2, resumed: 1, spend: 12, effectReceipts: [RECEIPT],
    served_model: "example-model", served_provider: "home" },
  failed: { status: "failed", output: { missing: ["note"] }, harvest: { declaredStatus: "BLOCKED" }, ...STAMP,
    errorClass: "unknown", error: "child exited rc=3: boom", attempts: 2, resumed: 1, spend: 12, effectReceipts: [RECEIPT],
    served_model: "example-model", served_provider: "home", ran: RAN },
  skipped: { status: "skipped",
    output: { skipped: "on_fail", caught_error: "child exited rc=3: boom", caught_error_class: "unknown" },
    caughtError: "child exited rc=3: boom", caughtErrorClass: "unknown", ...STAMP, errorClass: "unknown",
    error: "child exited rc=3: boom", attempts: 2, spend: 12 },
};

const PUBLISHED: readonly ReadStatus[] = ["pending", "done", "partial", "failed", "skipped"];

function collectNames(value: JsonValue, into: Set<string>): void {
  if (Array.isArray(value)) { for (const item of value) collectNames(item, into); return; }
  if (value === null || typeof value !== "object") return;
  for (const [name, item] of Object.entries(value)) { into.add(name); collectNames(item, into); }
}

function publishedNames(record: NodeRecord): Set<string> {
  const dag: MutableJsonObject = { status: record.status, type: "agent" };
  Object.assign(dag, recordTraceFields(record));
  const rows: MutableJsonObject[] = [dag];
  for (const status of PUBLISHED) {
    const exit: MutableJsonObject = { status, type: "agent", on_exit: true };
    Object.assign(exit, exitRecordTraceFields(record, status));
    rows.push(exit);
  }
  const names = new Set<string>();
  for (const row of rows) {
    for (const [name, value] of Object.entries(row)) {
      names.add(name);
      if (name === "output") collectNames(value, names);
    }
  }
  return names;
}

/** The record's names that no published row shows: what the step cost, the route that served it and what its command did. */
const HIDDEN: ReadonlySet<string> = new Set(["efp", "fp_rule_version", "attempts", "resumed", "harvest", "spend",
  "served_model", "served_provider", ...Object.keys(RAN)]);

test("every field a record can carry is shown in a published row or named as hidden", () => {
  for (const record of Object.values(EVERY_FIELD)) {
    const shown = publishedNames(record);
    const names = Object.keys(recordWireDoc(record));
    const neither = names.filter((name) => !shown.has(name) && !HIDDEN.has(name));
    const both = names.filter((name) => shown.has(name) && HIDDEN.has(name));
    assert.deepEqual(neither, [], `a '${record.status}' record's ${neither.join(", ")} is in no published row and not hidden`);
    assert.deepEqual(both, [], `a '${record.status}' record's ${both.join(", ")} is published and named hidden`);
  }
});
