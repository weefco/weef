import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import type { Settled } from "../src/engine/state.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { answered, checkRun, DIED, nodeOf, RunHost, type Child, type RunFacts } from "./support/run-host.ts";
import { typedGraph } from "./support/simulate.ts";

/** In the wake that sees `seed` end, `empty` dies and `passed` settles without running, which is all `behind` waits
 *  for; `below` can open there. */
const GRAPH: JsonObject = {
  name: "abort-order",
  nodes: [
    { id: "seed", type: "agent", goal: "list" },
    { id: "beside", type: "agent", fanout: { goal: "do {item}", items: ["p", "q", "r"] } },
    { id: "later", type: "agent", goal: "answer", after: ["beside"] },
    { id: "a", type: "agent", goal: "answer" },
    { id: "one", type: "echo", output: 1, after: ["a"] },
    { id: "below", type: "agent", after: ["one"], fanout: { goal: "do {item}", items: ["x", "y"] } },
    { id: "two", type: "echo", output: 1 },
    { id: "three", type: "echo", output: 1, after: ["two"] },
    { id: "passed", type: "agent", goal: "answer", after: ["seed"], when: "out.seed.ok == 2", on_skip: "pass" },
    { id: "empty", type: "agent", after: ["seed", "three"], fanout: { goal: "do {item}", items_from: "seed.items" } },
    { id: "behind", type: "agent", goal: "answer", after: ["passed"] },
    { id: "post", type: "agent", goal: "clean up" },
  ],
  on_exit: "post",
};
/** A seat for every child, so that nothing ready when the abort comes is still waiting for one. */
const PLAN = { ...typedGraph(GRAPH), width: { nodes: 9, items: 2 } };
const NOTHING: Settled = { status: "done", output: { items: [], ok: 1 } };
const ending = ({ key }: Pick<Child, "key">): Settled => nodeOf(key) === "seed" ? NOTHING : answered(key);

type Act =
  | { readonly op: "end"; readonly key: string; readonly how: "done" | "failed" }
  | { readonly op: "wake" }
  | { readonly op: "die" };
type Snap = RunFacts & {
  readonly recorded: readonly string[];
  /** The nodes that had a child when the abort was stored. */
  readonly begun: readonly string[] | undefined;
  /** What ran beside `post` when it started. */
  readonly beside: readonly string[];
};
type App = { readonly run: RunHost; begun: readonly string[] | undefined; beside: readonly string[]; closes: string | undefined };

const run = host<App, Act, null, Snap>({
  open: async () => {
    const app = new RunHost(PLAN);
    return { run: app, begun: undefined, beside: [], closes: await app.closes(ending) };
  },
  act: async (app, act) => {
    if (act.op === "end") {
      app.run.end(act.key, act.how === "done" ? ending(act) : DIED);
      return null;
    }
    const before = app.run.children.length;
    await app.run.wake(act.op === "die");
    if (app.run.checkpoint.aborted !== undefined) app.begun ??= app.run.children.map(({ key }) => nodeOf(key));
    if (app.run.children.slice(before).some(({ key }) => key === "post#0")) app.beside = app.run.running().map(({ key }) => key).filter((key) => key !== "post#0");
    // Looked at when the store may have moved and not at every act: it plays the rest of the run.
    app.closes = await app.run.closes(ending);
    return null;
  },
  observe: ({ run: app, ...seen }) => ({ ...app.facts(), ...seen, recorded: Object.keys(app.checkpoint.records) }),
});

export default test<Act, undefined, { run: typeof run }>({
  id: "abort-order",
  description: "a step aborts the run beside fans that have started, with children ending, wakes and deaths in any order",
  maxSteps: 32,
  hosts: { run },
  choices: (w): Choice<Act>[] => {
    const { verdict, running: live } = w.snapshots.run;
    if (verdict !== undefined) return [];
    return [
      choice<Act>({ op: "wake" }, 4), choice<Act>({ op: "die" }),
      ...live.flatMap((key) => [choice<Act>({ op: "end", key, how: "done" }, 4), ...(key === "seed#0" ? [] : [choice<Act>({ op: "end", key, how: "failed" })])]),
    ];
  },
  act: (w, act) => { w.hosts.run.send(act); },
  check: (w) => {
    const { started, recorded, begun, beside, verdict } = w.snapshots.run;
    checkRun(w.snapshots.run);
    const nodes = started.map(nodeOf);
    assert(!nodes.includes("behind"), "abort-starts-nothing", "`behind` was not ready when the abort came, and it started");
    assert(begun === undefined || nodes.every((id) => id === "post" || begun.includes(id)), "abort-starts-nothing", `had started ${String(begun?.join())}, then started ${started.join()}`);
    assert(beside.length === 0, "exit-runs-last", `on_exit started beside ${beside.join()}`);
    if (verdict === undefined) return;
    assert(verdict === "failed", "abort-fails", `closed ${verdict}`);
    assert(nodes.every((id) => recorded.includes(id)), "started-is-recorded", `started ${started.join()}, recorded ${recorded.join()}`);
    assert(nodes.includes("post"), "exit-runs", `closed without on_exit, started ${started.join()}`);
  },
});
