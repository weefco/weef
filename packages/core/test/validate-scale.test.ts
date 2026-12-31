import { test } from "node:test";
import assert from "node:assert/strict";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import { validate } from "../src/grammar/validate.ts";

// The door's cost must grow with the node count, not with its square; the cost is the CPU time this process spent, so a busy
// machine does not count.

const env = corpusEnv({ argvStableRoots: ["/srv/wf-stable"] });
type Raw = Record<string, unknown>;

/** A chain of `n` nodes, each waiting on the one before: plain echoes, or agents whose `when` reads that parent. */
function chain(n: number, predicated: boolean): Raw {
  const nodes: Raw[] = [];
  for (let i = 0; i < n; i += 1) {
    const node: Raw = predicated
      ? { id: `n${String(i)}`, type: "agent", goal: "g", timeout: 30 }
      : { id: `n${String(i)}`, type: "echo", output: { ok: true } };
    if (i > 0) node["after"] = [`n${String(i - 1)}`];
    if (predicated) node["when"] = i > 0 ? `out.n${String(i - 1)}.ok == 1` : "1 == 1";
    nodes.push(node);
  }
  return { name: "bench", nodes };
}

/** `gates` gates in one chain, each with a hold that outlasts the one lane at its end. */
function holdChain(gates: number): Raw {
  const nodes: Raw[] = [];
  for (let i = 0; i < gates; i += 1) {
    nodes.push({ id: `n${String(i)}`, type: "gate", hold_timeout: 600, question: "q", ...(i > 0 ? { after: [`n${String(i - 1)}`] } : {}) });
  }
  nodes.push({ id: "lane", type: "agent", goal: "g", timeout: 30, after: [`n${String(gates - 1)}`] });
  return { name: "bench", nodes };
}

/** The second validate over a shape, so the measurement is the door and not the graph's first parse. */
function costOf(graph: Raw): { cpuMs: number; rows: number } {
  validate(graph, env);
  const before = process.cpuUsage();
  const out = validate(graph, env);
  const { user, system } = process.cpuUsage(before);
  return { cpuMs: (user + system) / 1000, rows: out.ok === true ? 0 : out.errors.length };
}

/** The most CPU time the large graph may take; the ratio below catches the fault. */
const LARGE_MS = 4_000;

/** `rows` is what the door must say of the small and of the large graph: clean, unless the shape is a refused one. */
function assertLinear(small: Raw, large: Raw, name: string, largeMs: number = LARGE_MS, rows: readonly [number, number] = [0, 0]): void {
  const a = costOf(small);
  const b = costOf(large);
  assert.equal(a.rows, rows[0], `${name}: rows of the small graph`);
  assert.equal(b.rows, rows[1], `${name}: rows of the large graph`);
  assert.ok(
    b.cpuMs < a.cpuMs * 8 + 500,
    `${name}: ${a.cpuMs.toFixed(0)} ms of CPU at the small size and ${b.cpuMs.toFixed(0)} ms at the large one — ` +
      "four times the nodes must not cost more than eight times the time",
  );
  assert.ok(b.cpuMs < largeMs, `${name}: ${b.cpuMs.toFixed(0)} ms of CPU, and ${String(largeMs)} is the most it may take`);
}

test("a 12,000-node after chain is validated in work that grows with the node count", () => {
  assertLinear(chain(3_000, false), chain(12_000, false), "after chain");
});

test("a `when` on every node of that chain reads its parent, not its ancestry", () => {
  assertLinear(chain(3_000, true), chain(12_000, true), "predicated chain");
});

test("a hold_timeout on every gate of a chain finds the lane at its end in one walk", () => {
  assertLinear(holdChain(3_000), holdChain(12_000), "hold chain", LARGE_MS, [3_000, 12_000]);
});
