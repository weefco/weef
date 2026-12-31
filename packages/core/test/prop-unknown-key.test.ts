// The refusal of an unknown key, over seeded mutations of every closed key set: the nearest allowed
// key is named when one is near, the full list stays otherwise, a key placed elsewhere in the grammar
// keeps the list, and the answer is the same on every call.
// The nearest-key rule is restated here on purpose, so that a drift between this oracle and the
// refusal the validator builds fails the test instead of agreeing with itself.
import assert from "node:assert/strict";
import test from "node:test";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import type { ValidateEnv } from "../src/grammar/env.ts";
import { AGENT_KEYS, ECHO_KEYS, EXEC_KEYS, FANOUT_KEYS, GATE_KEYS, GRAPH_KEYS, GRAPH_RETRY_KEYS, JOIN_KEYS } from "../src/grammar/parse.ts";
import { REWORK_KEYS, WAIT_KEYS, type JsonObject, type JsonValue } from "../src/grammar/types.ts";
import { validate } from "../src/grammar/validate.ts";
import { jsonList } from "../src/grammar/wire.ts";
import { pyList, pyRepr } from "../src/json.ts";
import { rng, type Rng } from "./support/gen.ts";

const env: ValidateEnv = corpusEnv({
  argvStableRoots: ["/srv/wf-stable"],
  residency: { residentFiles: ["/srv/wf-stable/bin/probe"], realpaths: {}, linkedWorktrees: [] },
});

const SEED = 20261231;
const MUTATIONS_PER_CONTEXT = 7;

/** The node retry ladder's closed key set, restated: the source keeps it private to its own block rule. */
const RETRY_KEYS = ["transient", "bounded"] as const;

/** Every key a graph or a step of some kind accepts. A key of this union that is not accepted where it
 *  was written is a key placed elsewhere, which is no typo: the refusal keeps the list. */
const PLACED_KEYS: ReadonlySet<string> = new Set<string>([
  ...GRAPH_KEYS, ...AGENT_KEYS, ...GATE_KEYS, ...ECHO_KEYS, ...JOIN_KEYS, ...EXEC_KEYS,
]);

const CUTOFF = 0.6;

/** Code point order, so the tie-break inside one string never depends on UTF-16 units. */
function compareText(a: string, b: string): number {
  const left = Array.from(a);
  const right = Array.from(b);
  for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
    const x = (left[i] as string).codePointAt(0) as number;
    const y = (right[i] as string).codePointAt(0) as number;
    if (x !== y) return x < y ? -1 : 1;
  }
  return left.length - right.length;
}

/** The matched characters of a recursive longest-run walk: take the longest common run (earliest in
 *  `a`, then earliest in `b` on a tie), then do the same on the two pairs of prefixes and suffixes
 *  around it. Asymmetric: the first argument's earliest run wins, so a short key can match more of a
 *  long candidate than the candidate matches of the key. */
function sharedRuns(a: string, b: string): number {
  if (a.length === 0 || b.length === 0) return 0;
  let bestRun = 0;
  let bestA = 0;
  let bestB = 0;
  let previous = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    const row = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j += 1) {
      if (a[i - 1] !== b[j - 1]) continue;
      const run = (previous[j - 1] as number) + 1;
      row[j] = run;
      const atA = i - run;
      const atB = j - run;
      if (run > bestRun || (run === bestRun && (atA < bestA || (atA === bestA && atB < bestB)))) {
        bestRun = run;
        bestA = atA;
        bestB = atB;
      }
    }
    previous = row;
  }
  if (bestRun === 0) return 0;
  return bestRun
    + sharedRuns(a.slice(0, bestA), b.slice(0, bestB))
    + sharedRuns(a.slice(bestA + bestRun), b.slice(bestB + bestRun));
}

/** 2 * matched / (|candidate| + |key|); the sum of lengths is never 0 for a real key. */
function similarity(candidate: string, key: string): number {
  const total = candidate.length + key.length;
  if (total === 0) return 1;
  return (2 * sharedRuns(candidate, key)) / total;
}

/** The allowed key the refusal names: the highest ratio at or above the cutoff, and on an exact tie
 *  the larger candidate in code point order, so one key always gets one answer. */
function nearest(key: string, allowed: readonly string[]): string | undefined {
  const scored: [number, string][] = [];
  for (const candidate of allowed) {
    const score = similarity(candidate, key);
    if (score >= CUTOFF) scored.push([score, candidate]);
  }
  if (scored.length === 0) return undefined;
  scored.sort((x, y) => (y[0] - x[0]) || compareText(y[1], x[1]));
  return scored[0]?.[1];
}

type Context = {
  readonly name: string;
  readonly allowed: readonly string[];
  /** What the near refusal calls the place: `unknown key '<k>' for <about>: did you mean '<near>'?`. */
  readonly about: string;
  /** Words a place puts in front of both the near refusal and the list. */
  readonly prefix: string;
  /** Whether a key placed elsewhere in the grammar keeps the list here. */
  readonly placedGuard: boolean;
  /** Keys that some other rule consumes instead of refusing as unknown. */
  readonly skip?: (key: string) => boolean;
  readonly node: string | null;
  readonly field: (key: string) => string;
  readonly list: (key: string) => string;
  readonly doc: (key: string) => JsonObject;
};

const agentNode = (id: string, extra: JsonObject = {}): JsonObject => ({ id, type: "agent", goal: `Do ${id}.`, ...extra });

const show = (v: JsonValue): string => JSON.stringify(v) ?? String(v);

const CONTEXTS: readonly Context[] = [
  {
    name: "agent",
    allowed: AGENT_KEYS,
    about: "an agent",
    prefix: "",
    placedGuard: true,
    // An agent's `wait` is read as the node's wait seam, not refused as an unknown key.
    skip: (key) => key === "wait",
    node: "a",
    field: (key) => key,
    list: () => `unknown key for a node of type agent; allowed: ${jsonList([...AGENT_KEYS].sort())}`,
    doc: (key) => ({ name: "t", nodes: [agentNode("a", { [key]: 5 })] }),
  },
  {
    name: "graph",
    allowed: GRAPH_KEYS,
    about: "the graph",
    prefix: "",
    placedGuard: true,
    node: null,
    field: (key) => key,
    list: () => `unknown graph key; allowed: ${pyList([...GRAPH_KEYS].sort())}`,
    doc: (key) => ({ name: "t", nodes: [agentNode("a")], [key]: "x" }),
  },
  {
    name: "fanout",
    allowed: FANOUT_KEYS,
    about: "fanout",
    prefix: "",
    placedGuard: false,
    node: "a",
    field: (key) => `fanout.${key}`,
    list: () => `unknown key; allowed: ${jsonList([...FANOUT_KEYS].sort())}`,
    doc: (key) => ({ name: "t", nodes: [agentNode("a", { fanout: { items: ["x"], [key]: 1 } })] }),
  },
  {
    name: "wait",
    allowed: WAIT_KEYS,
    about: "a wait",
    prefix: "gate node wait: ",
    placedGuard: false,
    node: "g",
    field: (key) => `wait.${key}`,
    list: () => `unknown key ${show(1)}; allowed: ${show([...WAIT_KEYS].sort())}`,
    doc: (key) => ({
      name: "t",
      nodes: [agentNode("a"), { id: "g", type: "gate", after: ["a"], wait: { wait_s: 60, [key]: 1 } }],
    }),
  },
  {
    name: "retry",
    allowed: RETRY_KEYS,
    about: "retry",
    prefix: "",
    placedGuard: false,
    node: "a",
    field: () => "retry",
    list: (key) => `retry ${pyRepr({ [key]: 1 })} invalid: an object with optional integer keys ` +
      `${jsonList([...RETRY_KEYS].sort())}, each within its own bound {"bounded": 8, "transient": 8} ` +
      "(0 disables that ladder; transient = api_calls==0 re-spawns, bounded = resume re-drive after a progressed death)",
    doc: (key) => ({ name: "t", nodes: [agentNode("a", { retry: { [key]: 1 } })] }),
  },
  {
    name: "graph retry",
    allowed: GRAPH_RETRY_KEYS,
    about: "retry",
    prefix: "",
    placedGuard: false,
    node: null,
    field: () => "retry",
    list: () => `unknown key; allowed: ${pyList([...new Set(GRAPH_RETRY_KEYS)].sort())}`,
    doc: (key) => ({ name: "t", nodes: [agentNode("a")], retry: { [key]: 1 } }),
  },
  {
    name: "rework",
    allowed: REWORK_KEYS,
    about: "rework",
    prefix: "",
    placedGuard: false,
    node: "b",
    field: () => "rework",
    list: () => "rework must be {to, max_iters?} — `to` names the node the verdict sends work back to",
    doc: (key) => ({
      name: "t",
      nodes: [agentNode("a"), agentNode("b", { after: ["a"], rework: { to: "a", [key]: 2 } })],
    }),
  },
];

/** One seeded edit of an allowed key: five single-edit shapes that stay near it, and one key of
 *  characters no allowed key shares a run with, so both arms of the refusal are reached. */
function mutate(r: Rng, source: string, mode: number): string {
  const letters = "abcdefghijklmnopqrstuvwxyz";
  const pickLetter = (): string => letters[r.int(letters.length)] as string;
  switch (mode % 6) {
    case 0: {
      const at = r.int(source.length);
      return source.slice(0, at) + source.slice(at + 1);
    }
    case 1: {
      const at = r.int(source.length + 1);
      return source.slice(0, at) + pickLetter() + source.slice(at);
    }
    case 2: {
      const at = r.int(source.length);
      const was = source[at] as string;
      let now = pickLetter();
      while (now === was) now = pickLetter();
      return source.slice(0, at) + now + source.slice(at + 1);
    }
    case 3: {
      if (source.length < 2) return mutate(r, source, 0);
      const at = r.int(source.length - 1);
      return source.slice(0, at) + (source[at + 1] as string) + (source[at] as string) + source.slice(at + 2);
    }
    case 4: {
      const at = r.int(source.length);
      const ch = source[at] as string;
      return source.slice(0, at + 1) + ch + source.slice(at + 1);
    }
    default: {
      const far = "qxzjvw";
      let out = "";
      for (let i = 0, len = 4 + r.int(3); i < len; i += 1) out += far[r.int(far.length)] as string;
      return out;
    }
  }
}

function unknownKey(r: Rng, ctx: Context, source: string, mode: number): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const key = mutate(r, source, mode + attempt);
    if (key !== "" && !ctx.allowed.includes(key) && ctx.skip?.(key) !== true) return key;
  }
  assert.fail(`no unknown key for ${ctx.name} grew from '${source}'`);
}

type Want = { readonly node: string | null; readonly field: string; readonly msg: string; readonly branch: "near" | "far" | "placed" };

/** What the validator must answer for `key` in `ctx`: the nearest allowed key and nothing else when
 *  one is near, the full sorted list when none is, and the list for a key placed elsewhere. */
function expected(ctx: Context, key: string): Want {
  const placed = ctx.placedGuard && PLACED_KEYS.has(key);
  const hit = placed ? undefined : nearest(key, ctx.allowed);
  const msg = hit === undefined
    ? ctx.list(key)
    : `unknown key '${key}' for ${ctx.about}: did you mean '${hit}'?`;
  return {
    node: ctx.node,
    field: ctx.field(key),
    msg: `${ctx.prefix}${msg}`,
    branch: placed ? "placed" : hit === undefined ? "far" : "near",
  };
}

function rowsFor(doc: JsonObject, want: Want): readonly { node: unknown; field: string; msg: string }[] {
  const result = validate(doc, env);
  assert.equal(result.ok, false, `validate accepted '${want.field}' on ${want.node ?? "graph"}`);
  if (result.ok) return [];
  return result.errors.filter((row) => row.field === want.field);
}

function assertCase(ctx: Context, key: string, want: Want): void {
  const first = rowsFor(ctx.doc(key), want);
  const second = rowsFor(ctx.doc(key), want);
  assert.deepEqual(second, first, `'${key}' in ${ctx.name} got two different refusals`);
  assert.equal(first.length, 1, `one refusal for '${key}' in ${ctx.name}: ${JSON.stringify(first)}`);
  const row = first[0] as { node: unknown; field: string; msg: string };
  assert.equal(row.node, want.node, `the refused node of '${key}' in ${ctx.name}`);
  assert.equal(row.field, want.field, `the refused field of '${key}' in ${ctx.name}`);
  assert.equal(row.msg, want.msg, `the refusal of '${key}' in ${ctx.name}`);
  if (want.branch === "near") {
    assert.ok(!row.msg.includes("allowed"), `a near refusal carries no list: ${row.msg}`);
    assert.ok(!row.msg.includes("; allowed"), `a near refusal names one key only: ${row.msg}`);
  }
}

/** A key that another context accepts: nothing in `ctx` accepts it, so it is unknown here. */
function crossKey(r: Rng, ctx: Context): string {
  const pool = [...PLACED_KEYS, ...FANOUT_KEYS, ...WAIT_KEYS, ...RETRY_KEYS, ...GRAPH_RETRY_KEYS, ...REWORK_KEYS]
    .filter((key) => !ctx.allowed.includes(key) && ctx.skip?.(key) !== true);
  return r.pick([...new Set(pool)].sort());
}

test("an unknown key near an allowed one is refused with that key alone and without the list", () => {
  const r = rng(SEED);
  const counts = { near: 0, far: 0, placed: 0 };
  let cases = 0;
  for (const ctx of CONTEXTS) {
    const sources = [...ctx.allowed].sort();
    for (let i = 0; i < MUTATIONS_PER_CONTEXT; i += 1) {
      const key = unknownKey(r, ctx, r.pick(sources), i);
      const want = expected(ctx, key);
      assertCase(ctx, key, want);
      counts[want.branch] += 1;
      cases += 1;
    }
    const cross = crossKey(r, ctx);
    const want = expected(ctx, cross);
    assertCase(ctx, cross, want);
    counts[want.branch] += 1;
    cases += 1;
  }
  assert.ok(counts.near > 0 && counts.far > 0 && counts.placed > 0,
    `the generated keys reached every arm (near ${counts.near}, far ${counts.far}, placed ${counts.placed})`);
  console.log(`prop-unknown-key: ${String(cases)} cases (near ${String(counts.near)}, far ${String(counts.far)}, placed ${String(counts.placed)}), seed ${String(SEED)}`);
});
