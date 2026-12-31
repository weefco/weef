// What the guide for graphs says weef is, read out of keys.md and asked of the code.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { unreadableJsonRefusal } from "../src/grammar/errors.ts";
import { hostEnv, next, parseGraph, want, openLaunch, type ProbeResult, type Run } from "../src/index.ts";
import { runLaunch } from "../src/engine/run-state.ts";
import { ERROR_CLASSES } from "../src/engine/state.ts";
import { jsonErrorPlace } from "../src/json.ts";
import { laneWidths } from "../src/grammar/laws.ts";
import { validate } from "../src/grammar/validate.ts";
import { AGENT_KEYS, DEFAULTS_KEYS, ECHO_KEYS, EXEC_KEYS, FANOUT_KEYS, GATE_KEYS, GRAPH_KEYS, GRAPH_RETRY_KEYS, JOIN_KEYS, MODEL_POLICY_KEYS, PROVENANCE_KEYS } from "../src/grammar/parse.ts";
import {
  BEAD_CLOSE_KEYS, BUDGET_KEYS, CONSOLIDATE_KEYS, DECLARED_EFFECT_EXTERNAL_KEYS, DECLARED_EFFECT_LOCAL_KEYS,
  LEDGER_ARTIFACT_KEYS, PARAM_KEYS, REWORK_KEYS, RUN_CONTEXT_KEYS, SCHEMA_KEYWORDS, SHAPES, SHAPE_PRESETS,
  WAIT_KEYS, WHERE_KEYS, type JsonObject,
} from "../src/grammar/types.ts";

import { hostAtS } from "./support/simulate.ts";
const KEYS = readFileSync(join(import.meta.dirname, "..", "skills", "weef-graphs", "references", "keys.md"), "utf8");

/** The engine stamps a record with, so no reader takes one from an author: not keys of a graph. */
const STAMPS = ["route_verified", "substrate_substituted"];
const CODE_KEYS = new Set<string>([
  ...GRAPH_KEYS, ...AGENT_KEYS, ...GATE_KEYS, ...ECHO_KEYS, ...EXEC_KEYS, ...JOIN_KEYS,
  ...GRAPH_RETRY_KEYS, ...MODEL_POLICY_KEYS, ...PROVENANCE_KEYS, ...DEFAULTS_KEYS, ...FANOUT_KEYS,
  ...WAIT_KEYS, ...CONSOLIDATE_KEYS, ...BEAD_CLOSE_KEYS, ...DECLARED_EFFECT_LOCAL_KEYS, ...DECLARED_EFFECT_EXTERNAL_KEYS,
  ...RUN_CONTEXT_KEYS, ...PARAM_KEYS, ...BUDGET_KEYS, ...WHERE_KEYS, ...REWORK_KEYS, ...LEDGER_ARTIFACT_KEYS,
  ...SCHEMA_KEYWORDS,
].filter((key) => !STAMPS.includes(key)));

test("keys.md names every key the code accepts", () => {
  const missing = [...CODE_KEYS].filter((key) => !KEYS.includes(`\`${key}\``));
  assert.deepEqual(missing, [], `keys.md never names ${missing.join(", ")}`);
});

test("every key in a table of keys.md is one the code accepts", () => {
  const rows = KEYS.split("\n").filter((line) => line.startsWith("|")).map((line) => line.split("|")[1] ?? "");
  const named = rows.flatMap((cell) => [...cell.replace(/\([^)]*\)/gu, "").matchAll(/`([A-Za-z_][A-Za-z0-9_-]*)`/gu)].map(([, key = ""]) => key));
  const extra = named.filter((key) => !CODE_KEYS.has(key));
  assert.deepEqual(extra, [], `keys.md names keys the code does not have: ${extra.join(", ")}`);
});

test("the error classes of keys.md are the code's error classes", () => {
  const said = /in its record is one of: ([^.]+)\./u.exec(KEYS);
  assert.ok(said?.[1] !== undefined, "keys.md has no list of error classes");
  const documented = new Set([...said[1].matchAll(/`([a-z_][a-z0-9_]*)`/gu)].map(([, name = ""]) => name));
  const code = new Set<string>(ERROR_CLASSES);
  assert.deepEqual([...code].filter((name) => !documented.has(name)), [], "the code mints error classes keys.md leaves out");
  assert.deepEqual([...documented].filter((name) => !code.has(name)), [], "keys.md names error classes the code has not");
});

test("the shape presets of keys.md are the code's", () => {
  const row = KEYS.split("\n").find((line) => line.startsWith("| `shape` |")) ?? "";
  const said = new Map([...row.matchAll(/`(recon|build|review|publish)` (\d+) s and (\d+)/gu)].map(([, name = "", s = "", t = ""]) => [name, { max_turns: Number(t), timeout: Number(s) }]));
  assert.deepEqual(said, new Map(Object.entries(SHAPE_PRESETS)), row);
  assert.deepEqual(SHAPES, ["recon", "build", "review", "publish"]);
});

/** An accepted graph, or the rows that refused it. */
function door(graph: JsonObject): { ok: boolean; rows: string[] } {
  const result = validate(graph, hostEnv());
  return result.ok === true ? { ok: true, rows: [] } : { ok: false, rows: result.errors.map((row) => `${row.field}: ${row.msg}`) };
}
const agentGraph = (node: JsonObject): JsonObject => ({ name: "g", nodes: [{ id: "a", type: "agent", goal: "go", ...node }] });

/** The row of keys.md whose first cell is the named key; a missing row fails. */
function rowOf(key: string): string {
  const row = KEYS.split("\n").find((line) => line.startsWith(`| \`${key}\` |`));
  assert.ok(row !== undefined, `keys.md has no row for ${key}`);
  return row;
}
/** The number the given pattern captures in a row. */
function numberIn(row: string, around: RegExp): number {
  const found = around.exec(row);
  assert.ok(found?.[1] !== undefined, `no number matches ${String(around)} in: ${row}`);
  return Number(found[1]);
}

test("the wait limits of keys.md are the code's", () => {
  const row = rowOf("wait");
  const everyMost = numberIn(row, /`every_s` \(60 by default, at most (\d+)\)/u);
  const timeoutMost = numberIn(row, /`timeout_s` \(3600 by default, at most (\d+)\)/u);
  const checkMost = numberIn(row, /`check_timeout_s` \(at most (\d+)\)/u);
  const waitMost = numberIn(row, /`wait_s`: a time, at most (\d+)/u);
  const at = (wait: JsonObject): { ok: boolean; rows: string[] } => door({ name: "g", nodes: [{ id: "g", type: "gate", wait }] });
  const probe = ["/bin/true"];
  assert.equal(at({ every_s: everyMost, timeout_s: timeoutMost, check_timeout_s: 1, until_argv: probe }).ok, true, `every_s at ${String(everyMost)}`);
  assert.equal(at({ every_s: everyMost + 1, timeout_s: timeoutMost, check_timeout_s: 1, until_argv: probe }).ok, false, "every_s over");
  assert.equal(at({ every_s: 1, timeout_s: timeoutMost, check_timeout_s: 1, until_argv: probe }).ok, true, `timeout_s at ${String(timeoutMost)}`);
  assert.equal(at({ every_s: 1, timeout_s: timeoutMost + 1, check_timeout_s: 1, until_argv: probe }).ok, false, "timeout_s over");
  assert.equal(at({ every_s: 1, timeout_s: timeoutMost, check_timeout_s: checkMost, until_argv: probe }).ok, true, `check_timeout_s at ${String(checkMost)}`);
  assert.equal(at({ every_s: 1, timeout_s: timeoutMost, check_timeout_s: checkMost + 1, until_argv: probe }).ok, false, "check_timeout_s over");
  assert.equal(at({ wait_s: waitMost }).ok, true);
  assert.equal(at({ wait_s: waitMost + 1 }).ok, false);
  assert.equal(at({ check_timeout_s: 1 }).ok, false, "check_timeout_s without until_argv");
});

const FAILS: ProbeResult = { lastExit: 1, stdoutTail: "", stderrTail: "" };
function opened(wait: JsonObject): Run {
  const graph = { name: "limit", nodes: [{ id: "g", type: "gate", wait }] };
  return openLaunch(runLaunch({ graph }, { model: { provider: "none", modelId: "none" }, restartLimit: 0, caps: { maxConcurrency: 1, maxItemConcurrency: 1 } }), "/run", hostAtS(0));
}

test("the wait defaults of keys.md are the code's", () => {
  const row = rowOf("wait");
  const everyDefault = numberIn(row, /`every_s` \((\d+) by default/u);
  const timeoutDefault = numberIn(row, /`timeout_s` \((\d+) by default/u);
  const probeBound = numberIn(row, /and (\d+) s at most/);
  let atS = 0;
  let run = opened({ until_argv: ["true"] });
  assert.deepEqual(want(run).probes.map(({ timeoutS }) => timeoutS), [Math.min(everyDefault, probeBound)]);
  let record: { readonly status: string; readonly error?: string } | undefined;
  let checks = 0;
  for (let step = 0; step < 500 && record === undefined; step += 1) {
    const [probe] = want(run).probes;
    if (probe !== undefined) {
      run = next(run, { rounds: {}, probes: { [probe.id]: FAILS } }, hostAtS(atS));
      checks += 1;
      continue;
    }
    atS += everyDefault;
    run = next(run, { rounds: {} }, hostAtS(atS));
    record = (want(run).records as unknown as Record<string, { status: string; error?: string }> | undefined)?.["g"];
  }
  assert.ok(record !== undefined, `the gate never ended (${String(checks)} checks, at ${String(atS)} s)`);
  assert.equal(record.status, "failed");
  assert.match(String(record.error), new RegExp(`^wait: timed out after ${String(timeoutDefault)}s \\(check, attempt ${String(checks)}\\)$`, "u"));
});

test("the caps of keys.md are the code's", () => {
  const row = KEYS.split("\n").find((line) => line.startsWith("| `timeout`, `max_turns` |")) ?? "";
  const [, timeoutMost = "", turnsMost = ""] = /At most (\d+) and (\d+)/u.exec(row) ?? [];
  assert.notEqual(timeoutMost, "", row);
  for (const [field, most] of [["timeout", timeoutMost], ["max_turns", turnsMost]] as const) {
    assert.equal(door(agentGraph({ [field]: Number(most) })).ok, true, `${field} at ${most}`);
    assert.equal(door(agentGraph({ [field]: Number(most) + 1 })).ok, false, `${field} over ${most}`);
  }
  const idMost = numberIn(rowOf("id"), /at most (\d+)/u);
  assert.equal(door({ name: "g", nodes: [{ id: "a".repeat(idMost), type: "agent", goal: "go" }] }).ok, true);
  assert.equal(door({ name: "g", nodes: [{ id: "a".repeat(idMost + 1), type: "agent", goal: "go" }] }).ok, false);
  const title = /`display_title` \(at most (\d+) characters\)/u.exec(KEYS);
  assert.ok(title?.[1] !== undefined);
  assert.equal(door(agentGraph({ display_title: "t".repeat(Number(title[1])) })).ok, true);
  assert.equal(door(agentGraph({ display_title: "t".repeat(Number(title[1]) + 1) })).ok, false);
  const execPart = KEYS.split("## `exec`")[1]?.split("\n## ")[0] ?? "";
  const execAt = (node: JsonObject): boolean => door({ name: "g", nodes: [{ id: "e", type: "exec", argv: ["/bin/true"], ...node }] }).ok;
  const execTimeout = /\| `timeout` \| (\d+), at most (\d+) \|/u.exec(execPart);
  assert.ok(execTimeout?.[2] !== undefined, "no exec timeout row");
  assert.equal(execAt({ timeout: Number(execTimeout[2]) }), true);
  assert.equal(execAt({ timeout: Number(execTimeout[2]) + 1 }), false);
  const stdinMost = numberIn(execPart, /`stdin` \| its input, at most (\d+) characters/u);
  assert.equal(execAt({ stdin: "x".repeat(stdinMost) }), true);
  assert.equal(execAt({ stdin: "x".repeat(stdinMost + 1) }), false);
  const envMost = numberIn(execPart, /`env` \| names of variables it may see, at most (\d+)/u);
  const names = (count: number): string[] => Array.from({ length: count }, (_, index) => `V${String(index)}`);
  assert.equal(execAt({ env: names(envMost) }), true);
  assert.equal(execAt({ env: names(envMost + 1) }), false);
});

test("the concurrency default of keys.md is the code's", () => {
  const row = rowOf("concurrency");
  const said = numberIn(row, /(\d+) when left out/u);
  const limits = { maxConcurrency: 10_000, maxItemConcurrency: 10_000 };
  assert.equal(laneWidths({}, limits).concurrency, said);
});

test("the effects cap of keys.md is the code's", () => {
  const most = numberIn(rowOf("effects"), /At most (\d+) rows/u);
  const rows = (count: number): JsonObject[] => Array.from({ length: count }, (_, index) => ({ file: `work/a/out-${String(index)}.md` }));
  assert.equal(door(agentGraph({ effects: rows(most) })).ok, true, `effects at ${String(most)} rows`);
  assert.equal(door(agentGraph({ effects: rows(most + 1) })).ok, false, `effects over ${String(most)} rows`);
});

test("the params shapes of keys.md are the code's", () => {
  const at = (params: JsonObject): { readonly ok: boolean; readonly rows: string[] } =>
    door({ name: "g", params, nodes: [{ id: "a", type: "agent", goal: "Use {run.TOPIC} and {run.DEPTH}." }] });
  assert.equal(at({ TOPIC: { kind: "pin" }, DEPTH: { kind: "tune", domain: ["quick", "deep"] } }).ok, true, "pin without desc and tune without default");
  assert.equal(at({ TOPIC: { kind: "pin", desc: "what to study" }, DEPTH: { kind: "tune", desc: "how deep", domain: ["quick", "deep"], default: "quick" } }).ok, true);
  assert.equal(at({ TOPIC: { kind: "pin", domain: ["a"] }, DEPTH: { kind: "tune", domain: ["quick"] } }).ok, false, "pin with domain");
  assert.equal(at({ TOPIC: { kind: "pin", default: "a" }, DEPTH: { kind: "tune", domain: ["quick"] } }).ok, false, "pin with default");
  assert.equal(at({ TOPIC: { kind: "pin" }, DEPTH: { kind: "tune" } }).ok, false, "tune without domain");
  assert.equal(at({ TOPIC: { kind: "pin" }, DEPTH: { kind: "tune", domain: ["quick"], default: "deep" } }).ok, false, "tune default outside domain");
  assert.equal(at({ TOPIC: { kind: "pin", desc: " " }, DEPTH: { kind: "tune", domain: ["quick"] } }).ok, false, "empty desc");
});

const lcg = (seed: number) => () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648; };
const WORDS = ["", "a", "two words", "\"quoted\"", "back\\slash", "line\nbreak", "\u0007", "é", "#"];
const anyJson = (random: () => number, depth: number): unknown => {
  const pick = <T>(all: readonly T[]): T => all[Math.floor(random() * all.length)] as T;
  const kind = random();
  if (depth < 4 && kind < 0.35) return Array.from({ length: Math.floor(random() * 4) }, () => anyJson(random, depth + 1));
  if (depth < 4 && kind < 0.7) return Object.fromEntries(Array.from({ length: Math.floor(random() * 4) }, () => [pick(WORDS), anyJson(random, depth + 1)]));
  return pick<unknown>([true, false, null, 0, -1, 1.5, 1e30, -2e-7, 120, ...WORDS]);
};

test("jsonErrorPlace lands on the first character that cannot be there", () => {
  type Row = readonly [string, number, number];
  const fixed: readonly Row[] = [
    ["", 1, 1],
    ["   ", 1, 4],
    ["{", 1, 2],
    ['{"a":', 1, 6],
    ['{"a": }', 1, 7],
    ['{"a": 01}', 1, 8],
    ['{"a" 1}', 1, 6],
    ['{"a": "no}', 1, 11],
    ['{"a": "\\x"}', 1, 9],
    ['{"a": "\\u12z"}', 1, 12],
    ["[1, 2,]", 1, 7],
    ["[1 2]", 1, 4],
    ["tru", 1, 4],
    ["\n  {\n    \"a\": 1,\n    \"b\": 'x'\n}", 4, 10],
    ["\r\n[1,\r\n2,]", 3, 3],
    ['{"a": 1} tail', 1, 10],
    ['"line\nbreak"', 1, 6],
    ["[-]", 1, 3],
    ["nulll", 1, 5],
    ["{\"a\": .5}", 1, 7],
  ];
  for (const [text, line, column] of fixed) assert.deepEqual(jsonErrorPlace(text), { line, column }, JSON.stringify(text));
  const deep = "[".repeat(50_000);
  assert.deepEqual(jsonErrorPlace(deep), { line: 1, column: 50_001 });
  assert.equal(unreadableJsonRefusal("g.json", new SyntaxError("boom"), deep), "g.json is not valid JSON: line 1, column 50001: boom");
  const parsed = parseGraph("g.json", deep);
  assert.ok("refused" in parsed && parsed.refused.errorType === "graph_unreadable");
  assert.match(parsed.refused.error, /^g\.json is not valid JSON: line 1, column 50001: /u);
});

const inString = (text: string, at: number): boolean => {
  let is = false;
  for (let index = 0; index < at; index += 1) {
    if (is && text[index] === "\\") index += 1;
    else if (text[index] === "\"") is = !is;
    if (index >= at) return true;
  }
  return is;
};

test("a valid text that is broken at one place is refused at that place", () => {
  for (let seed = 0; seed < 300; seed += 1) {
    const random = lcg(seed);
    const text = JSON.stringify(anyJson(random, 0), null, seed % 3);
    for (let cut = 0; cut < 20; cut += 1) {
      const at = Math.floor(random() * (text.length + 1));
      // No JSON text goes on with a bare `#`, nor a string with a control character.
      const broken = text.slice(0, at) + (inString(text, at) ? "\u0001" : "#") + text.slice(at);
      const lines = text.slice(0, at).split("\n");
      assert.deepEqual(jsonErrorPlace(broken), { line: lines.length, column: (lines.at(-1) ?? "").length + 1 }, JSON.stringify(broken));
      const short = text.slice(0, at);
      try { JSON.parse(short); } catch { assert.deepEqual(jsonErrorPlace(short), { line: lines.length, column: (lines.at(-1) ?? "").length + 1 }, JSON.stringify(short)); }
    }
  }
});
