// What a round has used while it still runs, or by the time it was killed, which it never says itself.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { CLI, life, lives, logOf, scratch } from "./support.ts";

type Records = Readonly<Record<string, { readonly status: string; readonly error?: string; readonly error_class?: string; readonly attempts?: number; readonly spend?: number }>>;

/** Runs these steps to their end over the stand-in, and says what became of each and how long it all took. */
async function ran(agents: Readonly<Record<string, unknown>>, nodes: readonly object[], more: object = {}) {
  const { dir, script, env } = scratch(agents);
  mkdirSync(join(dir, "profiles", "writer"), { recursive: true });
  writeFileSync(join(dir, "profiles", "writer", "config.yaml"), "");
  writeFileSync(join(dir, "profiles", "writer", "workflow_team.json"), JSON.stringify({ accept_from: ["default"] }));
  writeFileSync(join(dir, "g.json"), JSON.stringify({ name: "usage", nodes, ...more }));
  const from = Date.now();
  const { stdout, stderr } = await life([CLI, "run", join(dir, "g.json")], env);
  assert.notEqual(stdout, "", stderr);
  const { run } = JSON.parse(stdout) as { readonly run: string };
  await life([CLI, "wait", run], env);
  const tookMs = Date.now() - from;
  const kept = join(String(env["WEEF_HOME"]), "runs", run, "run", "nodes");
  const records = Object.fromEntries(readdirSync(kept).map((name) => [name.replace(/\.json$/u, ""), JSON.parse(readFileSync(join(kept, name), "utf8"))])) as Records;
  return { records, tookMs, calls: logOf(script) };
}
const agent = (id: string, more: object = {}): object => ({ id, type: "agent", goal: `do ${id}`, timeout: 60, retry: { transient: 0, bounded: 0 }, ...more });

for (const profile of [undefined, "writer"]) {
  test(`a round over its step's max_input_tokens is ended while it runs${profile === undefined ? "" : ", in the home of its profile"}`, async () => {
    const { records: { a }, tookMs, calls } = await ran({ a: { reply: "on it", spend_tokens: 900, holds: true } }, [agent("a", { max_input_tokens: 500, ...(profile === undefined ? {} : { profile }) })]);
    assert.deepEqual([a?.status, a?.error_class], ["failed", "ceiling_exceeded"], JSON.stringify(a));
    assert.match(a?.error ?? "", /max_input_tokens=500;.*input_tokens=900/u);
    assert.ok(tookMs < 20_000, `it ran on for ${String(tookMs)} ms`);
    assert.ok(calls.length === 1 && !lives(calls[0]?.pid ?? 0), "the agent is still there");
  });
}

test("what a round had used when its time ran out counts, for the step and for the budget of the run", async () => {
  const { records: { a, b } } = await ran({ a: { reply: "on it", spend_tokens: 900, holds: true }, b: { answer: { ok: true } } },
    [agent("a", { timeout: 2 }), agent("b")], { concurrency: 1, budget: { tokens: 500 } });
  assert.equal(a?.spend, 900, JSON.stringify(a));
  assert.equal(b?.error_class, "budget_exhausted", JSON.stringify(b));
});

test("max_input_tokens counts new input only, and the budget of the run what came out of the cache too", async () => {
  // At once over, and at work until the cap ends it: both count alike.
  for (const [name, more, status] of [["over", { answer: { ok: true } }, "done"], ["at work", { reply: "on it", holds: true }, "failed"]] as const) {
    const { records: { a, b } } = await ran({ a: { spend_tokens: 100, cached_tokens: 9000, ...more }, b: { answer: { ok: true } } },
      [agent("a", { max_input_tokens: status === "done" ? 500 : 50 }), agent("b")], { concurrency: 1, budget: { tokens: 5000 } });
    assert.deepEqual([a?.status, a?.spend, b?.error_class], [status, 9100, "budget_exhausted"], `${name}: ${JSON.stringify([a, b])}`);
    if (status === "failed") assert.match(a?.error ?? "", /max_input_tokens=50;.*input_tokens=100\b/u);
  }
});

test("a round that died before it could say what it used is counted once", async () => {
  const { records: { a } } = await ran({ a: [{ sleep_before: 0.1, reply: "error code: 503", spend_tokens: 900, exit: 1 }, { answer: { ok: true }, spend_tokens: 30 }] },
    [agent("a", { retry: { transient: 1, bounded: 1 } })]);
  assert.deepEqual([a?.status, a?.attempts, a?.spend], ["done", 2, 930], JSON.stringify(a));
});
