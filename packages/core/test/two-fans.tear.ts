import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import type { JsonObject } from "../src/grammar/types.ts";
import { answered, checkRun, DIED, nodeOf, RunHost, type RunFacts } from "./support/run-host.ts";
import { typedGraph } from "./support/simulate.ts";

const WIDTH = { nodes: 3, items: 2 };
const ITEMS: Readonly<Record<string, string[]>> = { left: ["p", "q", "r"], right: ["x", "y"] };
const FILE = "right.md";

const GRAPH: JsonObject = {
  name: "two-fans",
  nodes: [...Object.entries(ITEMS).map(([id, items]) => ({ id, type: "agent", ...(id === "right" ? { effects: [{ file: FILE }] } : {}),
    fanout: { goal: "do {item}", items, quorum_mode: "all" } })),
  { id: "next", type: "agent", goal: "answer", after: ["left"] },
  { id: "last", type: "agent", goal: "answer", after: ["next", "right"] }],
  result: "last",
};
const PLAN = { ...typedGraph(GRAPH), width: WIDTH };
const EVERY_CHILD = [...Object.entries(ITEMS).flatMap(([id, items]) => items.map((_item, index) => `${id}#${String(index)}`)), "next#0", "last#0"];

type Act =
  | { readonly op: "end"; readonly key: string; readonly how: "done" | "failed" }
  | { readonly op: "wake" }
  | { readonly op: "die" };

const run = host<RunHost, Act, null, RunFacts>({
  open: () => {
    const app = new RunHost(PLAN);
    app.files.set(FILE, "a page");
    return app;
  },
  act: async (app, act) => {
    if (act.op === "end") app.end(act.key, act.how === "done" ? answered(act.key) : DIED);
    else await app.wake(act.op === "die");
    return null;
  },
  observe: async (app) => ({ ...app.facts(), closes: await app.closes((child) => answered(child.key)) }),
});

export default test<Act, undefined, { run: typeof run }>({
  id: "two-fans",
  description: "two fans share the seats and one owes a file, with children ending, wakes and deaths in any order",
  maxSteps: 24,
  hosts: { run },
  choices: (w): Choice<Act>[] => {
    const { verdict, running: live } = w.snapshots.run;
    if (verdict !== undefined) return [];
    return [
      choice<Act>({ op: "wake" }, 4), choice<Act>({ op: "die" }),
      ...live.flatMap((key) => [choice<Act>({ op: "end", key, how: "done" }, 4), choice<Act>({ op: "end", key, how: "failed" })]),
    ];
  },
  act: (w, act) => { w.hosts.run.send(act); },
  check: (w) => {
    const { running: live, started, verdict } = w.snapshots.run;
    checkRun(w.snapshots.run);
    assert(live.length <= WIDTH.nodes, "seat-width", `too many children at once: ${live.join()}`);
    for (const id of Object.keys(ITEMS)) {
      assert(live.filter((key) => nodeOf(key) === id).length <= WIDTH.items, "item-width", `too many items of one fan at once: ${live.join()}`);
    }
    assert(verdict !== "done" || EVERY_CHILD.every((key) => started.includes(key)), "done-ran-everything", `closed done, started ${started.join()}`);
  },
});
