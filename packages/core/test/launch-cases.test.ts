import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import { runLaunch } from "../src/engine/run-state.ts";
import type { JsonObject, JsonValue } from "../src/grammar/types.ts";
import { materialize, type LaunchArgs } from "../src/launch.ts";
import { open, openLaunch, want, type Run } from "../src/index.ts";

import { hostAtMs } from "./support/simulate.ts";
type Case = {
  readonly name: string;
  readonly graph: JsonObject;
  readonly args: {
    readonly name?: string;
    readonly concurrency?: number;
    readonly item_concurrency?: number;
    readonly run_context?: JsonObject | string;
  };
  readonly expect:
    | { readonly kind: "graph"; readonly graph: JsonObject;
        readonly run_meta: { readonly binding?: Readonly<Record<string, string>>; readonly concurrency?: number; readonly item_concurrency?: number } }
    | { readonly kind: "refuse" | "weef_refuse"; readonly error_type: string; readonly pairs: readonly (readonly [string, string])[] };
};

const fixtures = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/launch-cases.json", import.meta.url)), "utf8")) as {
  readonly cases: readonly Case[];
};
const env = corpusEnv({ pathDirs: ["/usr/bin", "/bin"] });

const launchArgs = (c: Case): LaunchArgs => ({
  ...(c.args.name === undefined ? {} : { name: c.args.name }),
  ...(c.args.concurrency === undefined ? {} : { concurrency: c.args.concurrency }),
  ...(c.args.item_concurrency === undefined ? {} : { itemConcurrency: c.args.item_concurrency }),
  ...(c.args.run_context === undefined ? {} : { runContext: c.args.run_context }),
});

/** A refusal's pairs: `[slot, "params"]` per params violation, `[node, field]` per graph row. */
const pairsOf = (launched: { errors: readonly { node: JsonValue | null; field: string }[] }): string[] =>
  [...new Set(launched.errors.map((row) => `${row.node === null ? "graph" : String(row.node)}\u0000${row.field}`))].sort();
const asPairs = (pairs: readonly (readonly [string, string])[]): string[] =>
  [...new Set(pairs.map(([a, b]) => `${a}\u0000${b}`))].sort();

test("materialize agrees with the reference on every recorded launch case", () => {
  assert.ok(fixtures.cases.length >= 60, `expected at least 60 launch cases, got ${fixtures.cases.length}`);
  for (const c of fixtures.cases) {
    const launched = materialize(c.graph, launchArgs(c), env);
    if (c.expect.kind === "graph") {
      assert.ok(launched.ok, `${c.name}: reference accepted it, weef refused (${launched.ok ? "?" : `${launched.errorType}: ${launched.error}`})`);
      assert.deepEqual(launched.graph, c.expect.graph, `${c.name}: materialized graph differs`);
      const { binding, concurrency = env.caps.maxConcurrency, item_concurrency = env.caps.maxItemConcurrency } = c.expect.run_meta;
      assert.deepEqual(launched.bindings && { ...launched.bindings }, binding, `${c.name}: bindings differ`);
      const { widths } = runLaunch(launched, { model: { provider: "", modelId: "" }, caps: env.caps, restartLimit: 1 });
      assert.deepEqual(widths, { concurrency, item_concurrency }, `${c.name}: widths differ`);
      continue;
    }
    assert.ok(!launched.ok, `${c.name}: reference refused it (${JSON.stringify(c.expect.pairs)}), weef accepted it`);
    assert.equal(launched.errorType, c.expect.error_type, `${c.name}: wrong refusal class`);
    assert.deepEqual(pairsOf(launched), asPairs(c.expect.pairs), `${c.name}: refusal pairs differ`);
  }
});

const judgedEnv = corpusEnv({
  pathDirs: ["/srv/stable/bin", "/usr/bin", "/bin"],
  argvStableRoots: ["/srv/stable"],
  residency: { residentFiles: ["/srv/stable/bin/prog"], realpaths: {}, linkedWorktrees: [] },
});
const GATE: JsonObject = { name: "check", nodes: [{ id: "g", type: "gate", wait: { until_argv: ["prog", "-x"], every_s: 1, timeout_s: 20 } }] };

test("a launch stores the file it judged for a bare-name check, and a later driver starts that file", () => {
  const opened = open(GATE, { env: judgedEnv, runDir: "/r", model: { provider: "seat", modelId: "m" } }, hostAtMs(0));
  assert.ok("run" in opened, `the door refused the graph: ${"refused" in opened ? JSON.stringify(opened.refused.errors) : ""}`);
  const run = opened.run;
  assert.deepEqual(run.launch.programs, [{ gate: "g", at: 0, path: "/srv/stable/bin/prog" }], "the judged file is stored with the launch");
  const [probe] = want(run).probes;
  assert.deepEqual(probe && [probe.argv, probe.file], [["prog", "-x"], "/srv/stable/bin/prog"]);
  // A later driver takes the stored launch up on its own: it asks for the same file, whatever its PATH finds.
  const stored = JSON.parse(JSON.stringify(run)) as Run;
  const later = openLaunch({ v: stored.v, ...stored.launch }, "/elsewhere", hostAtMs(0));
  const [again] = want(later).probes;
  assert.deepEqual(again && [again.argv, again.file], [["prog", "-x"], "/srv/stable/bin/prog"]);
});
