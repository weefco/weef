// The door's wait rule over generated waits: a gate wait is refused exactly when its deadline cannot outlast its wait.
// A check runs its first try after `wait_s`, and its park ends at `timeout_s` (3600 when the wait names none); a timer
// that names a `timeout_s` is cut at or before its own release. A timer without `timeout_s` is a plain release at any
// `wait_s`. A refusal names the step and both numbers; an accepted check has `wait_s < timeout_s`, so it runs at least once.
import assert from "node:assert/strict";
import test from "node:test";
import type { ValidateEnv } from "../src/grammar/env.ts";
import type { JsonObject, JsonValue } from "../src/grammar/types.ts";
import { validate } from "../src/grammar/validate.ts";
import { materialize } from "../src/launch.ts";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import { gauntletCase, mutateDoc, rng, type Rng } from "./support/gen.ts";

const env: ValidateEnv = corpusEnv({ argvStableRoots: [], pathDirs: ["/usr/bin", "/bin"] });

/** The `timeout_s` a check that names none gets: it bounds the whole park, not one try. */
const DEFAULT_TIMEOUT_S = 3600;
/** A command whose first try exits non-zero; the rule under test is about times, not about the command's answer. */
const CHECK_ARGV: readonly string[] = ["/bin/false"];
const WAIT_POOL = [0.5, 1, 5, 20, 59, 60, 600, 3599, 3600, 3600.5, 7200, 86399, 86400] as const;
const EVERY_POOL = [1, 2, 60, 600, 3600] as const;
const CHECK_TIMEOUT_POOL = [1, 5, 300, 3600, 86400] as const;

type WaitCase = {
  readonly wait: JsonObject;
  readonly check: boolean;
  readonly waitS: number | undefined;
  readonly timeoutS: number | undefined;
};

function waitCase(wait: Record<string, JsonValue>): WaitCase {
  const ws = wait["wait_s"];
  const ts = wait["timeout_s"];
  const argv = wait["until_argv"];
  return {
    wait,
    check: Array.isArray(argv) && argv.length > 0,
    waitS: typeof ws === "number" ? ws : undefined,
    timeoutS: typeof ts === "number" ? ts : undefined,
  };
}

/** One legal wait inside every bound: `wait_s` (0, 86400], `every_s` (0, 3600], `check_timeout_s` (0, 86400]. */
function genWait(r: Rng): WaitCase {
  const check = r.chance(0.6);
  const wait: Record<string, JsonValue> = {};
  if (check) wait["until_argv"] = [...CHECK_ARGV];
  // A check with a command and no `wait_s` first tries at once; a timer needs a `wait_s` to exist.
  const waitS = check && r.chance(0.15) ? undefined : r.pick(WAIT_POOL);
  if (waitS !== undefined) wait["wait_s"] = waitS;
  if (!r.chance(0.3)) {
    const near = waitS === undefined ? [] : [waitS - 1, waitS, waitS + 1].filter((v) => v > 0 && v <= 86400);
    wait["timeout_s"] = near.length > 0 && r.chance(0.6) ? r.pick(near) : r.pick(WAIT_POOL);
  }
  if (check) {
    if (r.chance(0.5)) wait["every_s"] = r.pick(EVERY_POOL);
    if (r.chance(0.4)) wait["check_timeout_s"] = r.pick(CHECK_TIMEOUT_POOL);
  }
  return waitCase(wait);
}

/** The truth table, not the engine: no `wait_s` means no wait that delays the first try; with a `timeout_s` the deadline
 * must be above the wait; a check without one is held to the default deadline, a timer without one is not. */
function impossible(w: WaitCase): boolean {
  if (w.waitS === undefined) return false;
  if (w.timeoutS !== undefined) return w.timeoutS <= w.waitS;
  return w.check && w.waitS >= DEFAULT_TIMEOUT_S;
}

/** Both numbers in the prose, in the one spelling the door prints: `timeout_s (N)` or `timeout_s (3600 by default)`. */
function namesBothNumbers(msg: string, w: WaitCase): void {
  assert.ok(w.waitS !== undefined, `a refusal always has a wait_s to name: ${msg}`);
  const timeout = w.timeoutS === undefined ? `${String(DEFAULT_TIMEOUT_S)} by default` : String(w.timeoutS);
  assert.ok(msg.includes(`timeout_s (${timeout})`), `the refusal names its timeout_s ${timeout}: ${msg}`);
  assert.ok(msg.includes(`wait_s (${String(w.waitS)})`), `the refusal names its wait_s ${String(w.waitS)}: ${msg}`);
}

test("the door refuses a wait exactly when its deadline cannot outlast its wait, naming the step and both numbers", () => {
  const seen = { refusedCheck: 0, refusedTimer: 0, refusedDefault: 0, acceptedCheck: 0, acceptedTimer: 0, bySelected: 0 };

  // One wait per seed, over the boundary around the default and every combination of the optional keys.
  for (let seed = 1; seed <= 48; seed += 1) {
    const w = genWait(rng(seed));
    const id = `clock${String(seed)}`;
    const result = validate({ name: "wait", nodes: [{ id, type: "gate", wait: w.wait }] }, env);
    const label = `${JSON.stringify(w.wait)} -> ${result.ok ? "accepted" : JSON.stringify(result.errors)}`;
    if (impossible(w)) {
      assert.equal(result.ok, false, `${label}: expected a refusal`);
      const rows = result.errors.filter((row) => row.field === "wait.timeout_s");
      assert.equal(rows.length, 1, `${label}: exactly one wait.timeout_s row`);
      assert.equal(rows[0]?.node, id, `${label}: the refusal names the step`);
      assert.match(String(rows[0]?.msg), /must be greater than/u, label);
      namesBothNumbers(String(rows[0]?.msg), w);
      if (w.check) seen.refusedCheck += 1;
      else seen.refusedTimer += 1;
      if (w.timeoutS === undefined) seen.refusedDefault += 1;
    } else {
      assert.equal(result.ok, true, `${label}: expected acceptance`);
      // The accepted wait can run its check at least once: the first try at `wait_s` lands before the deadline.
      if (w.waitS !== undefined && (w.check || w.timeoutS !== undefined)) {
        const deadline = w.timeoutS ?? DEFAULT_TIMEOUT_S;
        assert.ok(w.waitS < deadline, `${label}: an accepted wait leaves its first try inside the deadline`);
      }
      if (w.check) seen.acceptedCheck += 1;
      else seen.acceptedTimer += 1;
    }
  }
  for (const [name, count] of Object.entries(seen)) {
    if (name === "bySelected") continue;
    assert.ok(count > 0, `the generated waits never reached the ${name} arm: ${JSON.stringify(seen)}`);
  }

  // With `params` and `by`, the value that holds for this run is the wait judged, not its siblings.
  for (let seed = 100; seed < 124; seed += 1) {
    const r = rng(seed);
    const drawn = genWait(r);
    const good = impossible(drawn) ? waitCase({ wait_s: 2, timeout_s: 5 }) : drawn;
    const bad = impossible(drawn) ? drawn : waitCase({ until_argv: [...CHECK_ARGV], wait_s: 20, timeout_s: 20 });
    assert.ok(!impossible(good) && impossible(bad), "one arm is accepted and the other refused");
    const orders = r.chance(0.5) ? [good, bad] : [bad, good];
    const names = orders.map((_, at) => `v${String(at)}`);
    const patches: Record<string, JsonValue> = {};
    orders.forEach((one, at) => { patches[names[at] as string] = { wait: one.wait }; });
    const defaultName = r.pick(names);
    const chosen = r.chance(0.5) ? r.pick(names) : undefined;
    const graph = {
      name: "bywait",
      params: { mode: { kind: "tune", domain: names, default: defaultName } },
      nodes: [{ id: "clock", type: "gate", by: { mode: patches } }],
    };
    const winning = orders[names.indexOf(chosen ?? defaultName)] as WaitCase;
    const launched = materialize(graph, chosen === undefined ? {} : { runContext: { mode: chosen } }, env);
    const label = `${JSON.stringify(graph)} with ${chosen ?? defaultName}: ${JSON.stringify(launched.ok ? "accepted" : launched.errors)}`;
    if (impossible(winning)) {
      assert.equal(launched.ok, false, `${label}: the selected refused wait must be refused`);
      if (launched.ok) return;
      assert.equal(launched.errorType, "params_contract", label);
      const rows = launched.errors.filter((row) => row.field === "wait.timeout_s");
      assert.equal(rows.length, 1, `${label}: exactly one wait.timeout_s row`);
      assert.equal(rows[0]?.node, "clock", `${label}: the refusal names the step`);
      namesBothNumbers(String(rows[0]?.msg), winning);
    } else {
      assert.equal(launched.ok, true, `${label}: the selected accepted wait must be accepted`);
    }
    seen.bySelected += 1;
  }
  assert.ok(seen.bySelected === 24, `every generated by graph was judged: ${String(seen.bySelected)}`);

  // Whole generated documents never get a refusal for a wait that leaves its first try inside the deadline.
  let injected = 0;
  for (let seed = 0; seed < 12; seed += 1) {
    const doc = structuredClone(gauntletCase(7000 + seed, 8).graph) as Record<string, JsonValue>;
    const base = validate(doc, env);
    assert.equal(base.ok, true, `a generated document is valid by construction: ${JSON.stringify(base.ok ? "" : base.errors)}`);
    const nodes = doc["nodes"] as Record<string, JsonValue>[];
    const gate = nodes.find((node) => node["type"] === "gate" && node["wait"] !== undefined && typeof node["wait"] === "object");
    if (gate !== undefined) {
      const r = rng(7900 + seed);
      const waitS = r.pick([1, 5, 30, 600, 3600, 7200]);
      const wait: Record<string, JsonValue> = { until_argv: [...CHECK_ARGV], wait_s: waitS, timeout_s: waitS + r.pick([1, 60]) };
      if (r.chance(0.5)) wait["every_s"] = r.pick(EVERY_POOL);
      if (r.chance(0.5)) wait["check_timeout_s"] = r.pick(CHECK_TIMEOUT_POOL);
      gate["wait"] = wait;
      injected += 1;
      const judged = validate(doc, env);
      assert.equal(judged.ok, true, `a check with wait_s < timeout_s is not refused: ${JSON.stringify(judged.ok ? "" : judged.errors)}`);
    }
    const mutated = mutateDoc(rng(9100 + seed), doc);
    const verdict = validate(mutated, env);
    const waitRows = verdict.ok ? [] : verdict.errors.filter((row) => row.field === "wait.timeout_s");
    assert.deepEqual(waitRows, [], `seed ${String(seed)}: a mutated document with only satisfiable waits carries no wait refusal`);
  }
  assert.ok(injected > 0, "the generated documents carried a gate wait to judge");
});
