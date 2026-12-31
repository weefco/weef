// One test per mutation in the recorded corpus: its graph is replayed through validate() and must match the reference's (node,
// field) set and verdict exactly.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runMutations, type DiffRecord } from "../../../parity/validate-diff.ts";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import { validate } from "../src/grammar/validate.ts";
import type { ValidateEnv } from "../src/grammar/env.ts";
import type { ValidateResult } from "../src/grammar/errors.ts";
import type { JsonObject, ReplySchema, SCHEMA_KEYWORDS } from "../src/grammar/types.ts";

const corpusUrl = new URL("../../../parity/mutations/", import.meta.url);
const corpusDir = fileURLToPath(corpusUrl);
const { records } = runMutations(corpusDir);
const rowsById = new Map<string, string>(
  readFileSync(new URL("verdicts.jsonl", corpusUrl), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { id: string; row: string })
    .map((row) => [row.id, row.row]),
);
// The floor is a mass-deletion guard, not a census.
assert(records.length >= 790, `mutation corpus shrunk: ${records.length} records`);

const describe = (record: DiffRecord): string =>
  [
    record.acceptMismatch ? `accept ref=${record.okRef} ours=${record.okMine}` : "",
    ...record.refOnly.map((row) => `missing (${row.node === "" ? "graph" : row.node}, ${row.field}): ${row.msg}`),
    ...record.mineOnly.map((row) => `extra (${row.node === "" ? "graph" : row.node}, ${row.field}): ${row.msg}`),
  ]
    .filter((part) => part !== "")
    .join("\n    ");

for (const record of records) {
  test(`mutation ${rowsById.get(record.id) ?? record.id} — ${record.id}`, () => {
    assert.ok(record.agree, `parity mismatch against the recorded reference verdict\n    ${describe(record)}`);
  });
}

const env = corpusEnv({
  argvStableRoots: ["/srv/wf-stable"],
  residency: { residentFiles: ["/srv/wf-stable/bin/probe"], realpaths: {}, linkedWorktrees: [] },
});

/** The `(node, field)` pair set a result carries, as the parity contract spells it. */
function pairs(result: ValidateResult): Set<string> {
  return result.ok
    ? new Set<string>()
    : new Set(
        result.errors.map(
          (e) => `${e.node === null ? "" : e.node}\u0000${e.field}`,
        ),
      );
}

test("a hold that outlives every lane behind it is refused", () => {
  // One consumer lane, and it is shorter than the hold: the max-wall half trips.
  const graph = {
    name: "t",
    nodes: [
      { id: "g", type: "gate", options: ["ok"], hold_timeout: 3600 },
      { id: "a", type: "agent", goal: "go", timeout: 60, after: ["g"] },
    ],
  };
  const door = validate(graph, env);
  assert.equal(door.ok, false);
  assert.ok(pairs(door).has("g\u0000hold_timeout"), JSON.stringify(door.errors));
});

test("a fan-out ledger that names one source for two items is refused", () => {
  const graph = {
    name: "t",
    nodes: [
      { id: "a", type: "agent", goal: "produce the doc" },
      {
        id: "fan", type: "agent", goal: "fan out over it", after: ["a"],
        fanout: { items: ["x", "y"], ledger: ["a.doc", "a.doc"] },
      },
    ],
  };
  assert.ok(pairs(validate(graph, env)).has("fan\u0000fanout.ledger"));
});

test("the warning about a hold names every lane below the gate that is shorter, near or far", () => {
  const out = validate({ name: "t", nodes: [
    { id: "g", type: "gate", question: "q", hold_timeout: 100 },
    { id: "near", type: "agent", goal: "g", timeout: 60, after: ["g"] },
    { id: "pass", type: "echo", output: 1, after: ["near"] },
    { id: "far", type: "agent", goal: "g", timeout: 50, after: ["pass"] },
    { id: "long", type: "agent", goal: "g", timeout: 200, after: ["g"] },
    { id: "beside", type: "agent", goal: "g", timeout: 50 },
  ] }, env);
  assert.ok(out.ok);
  const holds = out.warnings.flatMap((warning) => typeof warning !== "string" && warning.field === "hold_timeout" ? [warning.msg] : []);
  assert.deepEqual(holds.map((msg) => /after-consumer '(\w+)' lane wall (\d+)s/.exec(msg)?.slice(1)), [["far", "50"], ["near", "60"]]);
});

test("s12 envelope: a library doc unwraps and reports meta.params against its refs", () => {
  const result = validate(
    {
      graph: {
        name: "enveloped",
        nodes: [{ id: "a", type: "agent", goal: "read {run.artifact} quietly" }],
      },
      meta: { params: { stale: { kind: "pin" } } },
    },
    env,
  );
  assert.equal(result.ok, true, result.ok ? "expected acceptance" : JSON.stringify(result.errors, null, 1));
  if (!result.ok) return;
  const warnings = result.warnings.map((w) => (typeof w === "string" ? w : w.msg)).join("\n");
  assert.ok(warnings.includes("s12 uncontracted run_context refs: artifact"), warnings);
  assert.ok(warnings.includes("s12 dead declared params: stale"), warnings);
});

// One defect, one row: a present non-list `nodes` prints the same single row as an empty list.
test("a present non-list `nodes` prints its rejection row once", () => {
  const once = [{ node: null, field: "nodes", msg: "nodes must be a non-empty list" }];
  for (const nodes of ["x", {}, null, []] as readonly unknown[]) {
    const result = validate({ name: "t", nodes }, env);
    if (result.ok) throw new Error(`expected a refusal for nodes: ${JSON.stringify(nodes)}`);
    const rows = result.errors.filter((row) => row.field === "nodes");
    assert.deepEqual(rows, once, `nodes: ${JSON.stringify(nodes)} -> ${JSON.stringify(result.errors)}`);
  }
});

const AGENT: JsonObject = { type: "agent", goal: "g" };
/** The rows for a graph of two agents, `a` and `c`, and one node more. */
function rowsWith(node: JsonObject): string[] {
  const result = validate({ name: "t", nodes: [{ id: "a", ...AGENT }, { id: "c", ...AGENT }, node] }, env);
  return result.ok ? [] : result.errors.map(({ node: id, field, msg }) => `${String(id)}:${field} ${msg}`);
}

// By hand, because the reference that the corpus was recorded from is older than the two keys.
test("the two skip keys need a `when`, and an alternate is another node", () => {
  const b: JsonObject = { id: "b", ...AGENT, after: ["a"] };
  const skips: JsonObject = { ...b, when: "out.a.ok == false" };
  const gate: JsonObject = { id: "g", type: "gate", options: ["y", "n"], question: "q", after: ["a"], when: "out.a.ok == false" };
  for (const fine of [{ ...skips, skip_ok: true }, { ...skips, skip_ok: false }, { ...skips, alternate_validation: "c" },
    { ...skips, alternate_validation: null }, { ...gate, skip_ok: true, alternate_validation: "c" }]) {
    assert.deepEqual(rowsWith(fine), [], JSON.stringify(fine));
  }
  const refused: readonly (readonly [JsonObject, RegExp])[] = [
    [{ ...b, skip_ok: true }, /^b:skip_ok .*needs a `when`/u],
    [{ ...b, alternate_validation: "c" }, /^b:alternate_validation .*needs a `when`/u],
    [{ ...skips, skip_ok: "yes" }, /^b:skip_ok .*must be a boolean/u],
    [{ ...skips, alternate_validation: "nowhere" }, /^b:alternate_validation .*must name an existing node/u],
    [{ ...skips, alternate_validation: 7 }, /^b:alternate_validation .*must name an existing node/u],
    [{ ...skips, alternate_validation: "b" }, /^b:alternate_validation .*cannot name the node itself/u],
    [{ id: "e", type: "echo", after: ["a"], output: { k: 1 }, skip_ok: true }, /^e:skip_ok unknown key for a node of type echo/u],
    [{ id: "j", type: "join", after: ["a"], keys: { k: "a.ok" }, alternate_validation: "a" }, /^j:alternate_validation unknown key for a node of type join/u],
  ];
  for (const [node, row] of refused) {
    const rows = rowsWith(node);
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.match(rows[0] ?? "", row);
  }
});

test("a shape is one of the presets, also for a name that every JavaScript object answers for", () => {
  for (const shape of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"]) {
    assert.deepEqual(rowsWith({ id: "b", ...AGENT, shape }), [`b:shape shape '${shape}' invalid; allowed: ['build', 'publish', 'recon', 'review']`]);
  }
  assert.deepEqual(rowsWith({ id: "b", ...AGENT, shape: "recon" }), []);
});

test("a null shape and a null turn cap are not set, so there is nothing to say of them", () => {
  for (const graph of [{ nodes: [{ id: "a", ...AGENT, shape: null }] }, { defaults: { max_turns: null }, nodes: [{ id: "a", ...AGENT }] }]) {
    const result = validate({ name: "t", ...graph }, env);
    assert.deepEqual(result.ok ? result.warnings : result.errors, []);
  }
});

test("a `when` nested too deep is one row of its node", () => {
  const when = `${"(".repeat(40_000)}out.a.ok == 1${")".repeat(40_000)}`;
  const rows = rowsWith({ id: "g", type: "gate", question: "q", after: ["a"], when });
  assert.equal(rows.length, 1, JSON.stringify(rows).slice(0, 400));
  assert.match(rows[0] ?? "", /^g:when when: RecursionError: maximum recursion depth exceeded \(grammar: /u);
});

type EdgeCase = {
  readonly name: string;
  readonly graph: unknown;
  readonly expected_errors: readonly { readonly node: string; readonly field: string }[];
  /** weef's answer where it refuses more than the pinned reference whose answer `expected_errors` holds. */
  readonly weef_expected_errors?: readonly { readonly node: string; readonly field: string }[];
};
const edges = (JSON.parse(readFileSync(new URL("./fixtures/edge-cases.json", import.meta.url), "utf8")) as { readonly cases: readonly EdgeCase[] }).cases;
const HOST_FILES = ["/bin/true", "/bin/sh", "/usr/bin/env", "/usr/bin/python3", "/usr/bin/perl", "/etc/passwd", "/etc/hosts"];
/** A host that holds these files. */
const host = (residentFiles: readonly string[], realpaths = {}, linkedWorktrees: readonly string[] = [], pathDirs = ["/usr/bin", "/bin"]): ValidateEnv =>
  corpusEnv({ argvStableRoots: [], pathDirs, residency: { residentFiles, realpaths, linkedWorktrees } });
const edgeEnv = host(HOST_FILES);

for (const { name, graph, expected_errors, weef_expected_errors } of edges) {
  test(`edge ${name}`, () => {
    const expected = weef_expected_errors ?? expected_errors;
    assert.deepEqual([...pairs(validate(graph, edgeEnv))].sort(), expected.map((row) => `${row.node}\u0000${row.field}`).sort());
  });
}

// `bun run check` fails here on a schema keyword the closed list lacks.
const everyKeywordIsListed: [Exclude<keyof ReplySchema, (typeof SCHEMA_KEYWORDS)[number]>] extends [never] ? true : false = true;
void everyKeywordIsListed;

/** A graph the recordings do not hold, and every row the door prints for it. */
type Hand = { readonly name: string; readonly graph: JsonObject; readonly env?: ValidateEnv; readonly rows: readonly (readonly [node: string | null, field: string, msg: string])[] };
const agent = (id: string, extra: JsonObject = {}): JsonObject => ({ id, ...AGENT, ...extra });
const nodes = (...list: JsonObject[]): JsonObject => ({ name: "t", nodes: list });
const checking = (...until_argv: string[]): JsonObject => nodes(agent("a"), { id: "g", type: "gate", after: ["a"], wait: { until_argv } });
const notResident = (at: number, token: string, why: string): readonly [string, string, string] =>
  ["g", "wait.until_argv", `gate node wait: argv[${String(at)}] "${token}" is not resident (${why}); use a stable install root`];
const OUTSIDE = "unrooted: entrypoint resolves outside the stable install roots [/usr, /bin, /sbin, /opt]; WEEF_ARGV_STABLE_ROOTS sets the ones after /opt, as a path-separated list that replaces them";
const duplicate = [null, "nodes", "duplicate node ids: ['b']"] as const;
const badAfter = ["b", "after", "after must be a list of node id strings"] as const;
const onExit = (exit: string, after: JsonObject[string]): JsonObject => ({ ...nodes(agent(exit), agent("b", { after })), on_exit: exit });
const fed = (after: string[]): JsonObject => agent("b", { after, fanout: { items: ["x"], ledger: ["a.doc"] } });

const TIERS = `invalid: must be one of ["full", "quiet", "silent"]`;
const nodeTier = (value: string): string => `wake_tier ${value} ${TIERS} (full = every notice about this node wakes; quiet = its fan-out straggler observation records without waking; silent = its node-subject notices record, including this gate's own hold)`;

/** A solo step that has the address of a fan-out's item. */
const aliased = (id: string, item: string): readonly [string, string, string] =>
  [id, "id", `node id '${id}' aliases item ${item} of fan-out node 'fan': work/fan.${item} and nodes/fan.${item}.json are that item's work dir and record, so this node has neither of its own — rename the solo node (the .<int> suffix is a fan-out's item address, and the item count is dynamic)`];
const fanning = agent("fan", { fanout: { items: ["p"] } });
const seeded = (artifact: JsonObject): JsonObject => nodes(agent("a"), agent("fan", { after: ["a"], fanout: { items: ["x"], ledger: [{ source: "a.ok", artifact }] } }));
const HEX = "0aF".repeat(22).slice(0, 64);

const HAND: readonly Hand[] = [
  { name: "a path the host does not hold", graph: checking("/usr/bin/true"), rows: [notResident(0, "/usr/bin/true", "missing: entrypoint absent or not a file at check time")] },
  { name: "a volatile segment", graph: checking("/usr/bin/tmp/probe.sh"), rows: [notResident(0, "/usr/bin/tmp/probe.sh", "volatile: folder 'tmp' on the path: a program may not sit under .worktrees, worktrees, grafts, lanes, scratch, tmp, cache, workflows, because a tree that holds such a folder may move")] },
  { name: "a link out of the stable roots", graph: checking("/usr/bin/lnk"), env: host(["/usr/bin/lnk", "/etc/x"], { "/usr/bin/lnk": "/etc/x" }), rows: [notResident(0, "/usr/bin/lnk", OUTSIDE)] },
  { name: "a linked git worktree", graph: checking("/opt/wt/run.sh"), env: host(["/opt/wt/run.sh"], {}, ["/opt/wt"]), rows: [notResident(0, "/opt/wt/run.sh", "volatile: entrypoint is inside a linked git worktree")] },
  { name: "a bare name and no PATH", graph: checking("env"), env: host(HOST_FILES, {}, [], []), rows: [notResident(0, "env", "missing: entrypoint not found on PATH")] },
  { name: "a script operand", graph: checking("/usr/bin/python3", "/etc/passwd"), rows: [notResident(1, "/etc/passwd", OUTSIDE)] },
  // The parent map holds one entry an id, the last; an empty one falls back to the node's own `after`.
  { name: "a ledger source upstream of the first of two nodes of one id", graph: nodes(agent("a"), fed(["a"]), agent("b", { after: [] })), rows: [duplicate] },
  { name: "a ledger source upstream of the last of them", graph: nodes(agent("a"), fed([]), agent("b", { after: ["a"] })), rows: [duplicate] },
  // The members of `after` are compared with the name as they are, so 1 is not "1".
  { name: "an `after` of 1 beside an on_exit of 1", graph: onExit("1", [1]), rows: [badAfter] },
  { name: "an `after` of null beside an on_exit of None", graph: onExit("None", [null]), rows: [badAfter] },
  { name: "a mixed `after` that names the exit node", graph: onExit("a", ["a", 1]), rows: [[null, "on_exit", "ordinary node 'b' cannot depend on on_exit 'a'"], badAfter] },
  // A name off Object.prototype is a name like any other.
  { name: "a profile named constructor", graph: nodes(agent("a", { profile: "constructor" })), rows: [["a", "profile", "profile 'constructor' cannot be used: weef has no profiles"]] },
  { name: "a model named constructor beside its provider", graph: nodes(agent("a", { model: "constructor", provider: "openai" })), rows: [] },
  { name: "a model named constructor", graph: nodes(agent("a", { model: "constructor" })), rows: [["a", "model", "node 'a': unknown model 'constructor' — not a tier, alias, or provider/model id; a model is named <provider>/<model>, and short names come from the file that WEEF_MODEL_TABLE names"]] },
  { name: "an outside change that a step declares", graph: nodes(agent("a", { effects: [{ target: "pr:7", "expected-readback": "open" }] })), rows: [] },
  // `items_from` settles the number of items at run time, so an index past the list is taken too.
  ...["0", "7", "007"].map((item): Hand => ({ name: `a step named fan.${item} beside the fan-out`, graph: nodes(fanning, agent(`fan.${item}`)), rows: [aliased(`fan.${item}`, item)] })),
  { name: "a fan-out named as another's item", graph: nodes(fanning, agent("fan.1", { fanout: { items: ["r"] } })), rows: [aliased("fan.1", "1")] },
  { name: "names that are no item's address", graph: nodes(fanning, agent("fan.items"), agent("join.1"), agent("solo"), agent("solo.1")), rows: [] },
  // A ledger's digest may be in any case; a step's own file has no such reader.
  { name: "a ledger digest in mixed case", graph: seeded({ file: "x", sha256: HEX }), rows: [] },
  ...["ab", "z".repeat(64)].map((sha256): Hand => ({ name: `a ledger digest of ${sha256.slice(0, 2)}…`, graph: seeded({ file: "x", sha256 }), rows: [["fan", "fanout.ledger", `ledger row 0 artifact.sha256 '${sha256}' must be a 64-char hex digest`]] })),
  { name: "a ledger file by its absolute path", graph: seeded({ file: "/etc/passwd" }), rows: [["fan", "fanout.ledger", "ledger row 0 artifact.file '/etc/passwd' must be a non-empty relative path under the run dir"]] },
  { name: "a declared file's digest in lower case", graph: nodes(agent("a", { effects: [{ file: "x", sha256: HEX.toLowerCase() }] })), rows: [] },
  ...[HEX, "ab", "z".repeat(64)].map((sha256): Hand => ({ name: `a declared file's digest of ${sha256.slice(0, 3)}…`, graph: nodes(agent("a", { effects: [{ file: "x", sha256 }] })), rows: [["a", "effects[0]", "effects[0] sha256 must be a 64-hex digest"]] })),
  // What a closed set of values or keys prints; the recordings compare no words.
  { name: "wake_tier at the root", graph: { ...nodes(agent("a")), wake_tier: 1 }, rows: [[null, "wake_tier", `wake_tier 1 ${TIERS} (full = wake on every notice about a node; quiet = that node's straggler observation records without waking; silent = its node-subject notices record, including a gate's own hold). Run-terminal wakes are never tiered.`]] },
  { name: "wake_tier on an agent", graph: nodes(agent("a", { wake_tier: 1 })), rows: [["a", "wake_tier", nodeTier("1")]] },
  { name: "wake_tier and context on a gate", graph: nodes({ id: "g", type: "gate", wake_tier: "loud", context: 5 }), rows: [["g", "wake_tier", nodeTier("'loud'")], ["g", "context", "context 5 must be a string"]] },
  { name: "harvest_policy", graph: nodes(agent("a", { harvest_policy: 1 })), rows: [["a", "harvest_policy", 'harvest_policy 1 invalid: must be one of ["strict", "validate"] (strict = a harvest-on-death partial blocks plain after-edges; validate = a schema-valid, self-declared-complete harvest commits done)']] },
  { name: "on_skip", graph: nodes(agent("a", { on_skip: 1 })), rows: [["a", "on_skip", 'on_skip 1 invalid; allowed: ["pass", "prune"]']] },
  { name: "the wait of a join", graph: nodes(agent("a"), { id: "j", type: "join", after: ["a"], keys: { k: "a.goal" }, wait: 1 }), rows: [["j", "wait", 'join wait 1 invalid; allowed: ["terminal", "any"]']] },
  { name: "retry.mode", graph: { ...nodes(agent("a")), retry: { mode: 1 } }, rows: [[null, "retry.mode", "invalid retry.mode 1; allowed: ['wall', 'work-metered']"]] },
  { name: "a key that a wait block does not have", graph: nodes({ id: "g", type: "gate", wait: { wait_s: 1, grace: "grace" } }), rows: [["g", "wait.grace", 'gate node wait: unknown key "grace"; allowed: ["check_timeout_s","every_s","timeout_s","until_argv","wait_s"]']] },
  { name: "check_timeout_s without a check", graph: nodes({ id: "g", type: "gate", wait: { wait_s: 1, check_timeout_s: 5 } }), rows: [["g", "wait.check_timeout_s", "gate node wait: check_timeout_s bounds an until_argv attempt; this wait has no until_argv"]] },
  { name: "check_timeout_s of nothing", graph: nodes({ id: "g", type: "gate", wait: { until_argv: ["/bin/true"], check_timeout_s: 0 } }), rows: [["g", "wait.check_timeout_s", "gate node wait: check_timeout_s must be a number in (0, 86400]"]] },
  { name: "display_title without a word, and one that is too long", graph: nodes(agent("a", { display_title: " " }), agent("b", { display_title: "\u{1F600}".repeat(101) }), agent("c", { display_title: "\u{1F600}".repeat(100) })), rows: [["a", "display_title", "display_title must be a non-empty display string"], ["b", "display_title", "display_title is 101 chars; the cap is 100"]] },
  { name: "read_only on a gate, and as a word", graph: nodes(agent("a", { read_only: "yes" }), { id: "g", type: "gate", question: "?", read_only: true }), rows: [["a", "read_only", "read_only must be a boolean (true = spawn this node with the read-only tool surface)"], ["g", "read_only", "read_only is agent-only (it restricts a spawned child's tool surface; gate/echo/join spawn nothing)"]] },
  { name: "mode", graph: nodes(agent("a", { mode: "swarm" })), rows: [["a", "mode", "mode 'swarm' invalid; allowed: ['agent', 'single_call']"]] },
  { name: "what an agent that answers once cannot do", graph: nodes(agent("a", { mode: "single_call", repo: "/src", publishes: true, shape: "build", max_turns: 3 }), agent("b", { mode: "single_call", max_turns: 2, timeout: 600 })), rows: [
    ["a", "repo", "single_call nodes have zero tools and cannot own a repo lane"], ["a", "publishes", "single_call nodes have zero tools and cannot publish"],
    ["a", "shape", "shape presets are agent-run budgets; single_call uses its own small preset"], ["a", "max_turns", "single_call max_turns must be <= 2 (one model call; no tool loop exists)"],
  ] },
  { name: "defaults.after_partial", graph: { ...nodes(agent("a")), defaults: { after_partial: "yes" } }, rows: [[null, "defaults.after_partial", "after_partial 'yes' must be a boolean"]] },
  { name: "a check for each item, a key that a fan-out no longer has", graph: nodes(agent("a", { fanout: { items: ["x"], precheck_argv: ["/bin/true"] } })), rows: [["a", "fanout.precheck_argv", 'unknown key; allowed: ["goal", "items", "items_from", "ledger", "quorum", "quorum_drain_s", "quorum_mode", "schema"]']] },
];
for (const { name, graph, env: on = edgeEnv, rows } of HAND) {
  test(`hand row: ${name}`, () => {
    const result = validate(graph, on);
    assert.deepEqual(result.ok ? [] : result.errors.map((row) => [row.node, row.field, row.msg]), rows);
  });
}

test("display_title without a word, and one that is too long, on a gate, a join and a step without a type", () => {
  const graph = nodes(
    agent("a"),
    { id: "g", type: "gate", question: "q", display_title: " " },
    { id: "j", type: "join", after: ["a"], keys: { k: "a.goal" }, display_title: "\u{1F600}".repeat(101) },
    { id: "x", goal: "g", display_title: 7 },
  );
  const result = validate(graph, env);
  assert.equal(result.ok, false);
  if (result.ok) return;
  const titled = result.errors.filter((row) => row.field === "display_title" && !row.msg.startsWith("unknown key"));
  assert.deepEqual(titled.map((row) => [row.node, row.msg]), [
    ["g", "display_title must be a non-empty display string"],
    ["j", "display_title is 101 chars; the cap is 100"],
    ["x", "display_title must be a non-empty display string"],
  ]);
  for (const id of ["g", "j", "x"]) assert.ok(pairs(result).has(`${id}\u0000display_title`), `missing display_title row for ${id}`);
});

test("a `when` that reads `constructor` off a schema that does not declare it is reported dead", () => {
  const schema = { type: "object", properties: { x: { type: "string" } } };
  const result = validate(nodes(agent("a", { schema }), agent("b", { after: ["a"], when: "out.a.constructor == 1" })), env);
  assert.deepEqual(result.ok && result.warnings.map((row) => (typeof row === "string" ? row : [row.node, row.field])), [["b", "when"]]);
});

for (const [read, missing] of [["x", undefined], ["deep.y", undefined], ["deep.z", "z"]] as const) {
  test(`a \`when\` on out.a.${read} is ${missing === undefined ? "not warned about: the schema declares it" : "reported dead: the schema declares its parent only"}`, () => {
    const schema = { type: "object", properties: { x: { type: "string" }, deep: { type: "object", properties: { y: { type: "string" } } } } };
    const result = validate(nodes(agent("a", { schema }), agent("b", { after: ["a"], when: `out.a.${read} == 'go'` })), env);
    const said = result.ok ? result.warnings.map((row) => (typeof row === "string" ? row : row.msg)) : ["refused"];
    assert.deepEqual(said.map((msg) => /declares no property '(\w+)'/u.exec(msg)?.[1]), missing === undefined ? [] : [missing]);
  });
}

test("a cap that `defaults` writes as null is declined, not filled from the shape preset", () => {
  const result = validate({ ...nodes(agent("b")), defaults: { timeout: null, max_turns: 30 } }, env);
  const [baked] = result.ok ? result.baked["nodes"] as readonly JsonObject[] : [];
  assert.deepEqual([baked?.["max_turns"], "timeout" in (baked ?? {})], [30, false]);
});
