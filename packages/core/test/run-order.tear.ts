import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { fanoutWireRow, type FanoutItem, type FanoutRow } from "../src/engine/fanout.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { answered, checkRun, DIED, FIRST_WORDS, nodeOf, RunHost, type Moment, type RunFacts } from "./support/run-host.ts";
import { typedGraph } from "./support/simulate.ts";

const WIDTH = { nodes: 3, items: 2 };
const WINDOW_S = 3;
/** How far the clock moves between wakes: some way into the window, to its last millisecond, and to its end. */
const TICKS_MS = [1000, WINDOW_S * 1000 - 1, WINDOW_S * 1000];
const ITEMS = ["p", "q", "r", "s"];

/** Two items meet the quorum, which opens a drain window over the other two; `last` waits for everything. */
const GRAPH = {
  name: "run-order",
  nodes: [
    { id: "lone", type: "agent", goal: "answer" },
    { id: "fan", type: "agent", fanout: { goal: "do {item}", items: ITEMS, quorum: 2, quorum_drain_s: WINDOW_S } },
    { id: "last", type: "agent", goal: "answer", after: ["lone", "fan"], inputs: ["fan.items"] },
  ],
  result: "last",
} satisfies JsonObject;
const PLAN = { ...typedGraph(GRAPH), width: WIDTH };

type Act =
  | { readonly op: "end"; readonly key: string; readonly how: "done" | "failed" | "lost" }
  /** It answers, and the end of its round is yet to come. */
  | { readonly op: "say"; readonly key: string }
  /** The driver on to its next stop, and `wake` through to its commit. Either begins a wake when none is in hand. */
  | { readonly op: "look" }
  | { readonly op: "wake" }
  | { readonly op: "die" }
  | { readonly op: "tick"; readonly ms: number };
type Snap = RunFacts & { readonly said: readonly string[]; readonly misjudged: readonly string[]; readonly fan: Fan; readonly stands: boolean; readonly windowOpen: boolean };
/** The fan as the last commit left it, beside what its children really did. */
type Fan = {
  readonly rows: Readonly<Record<string, FanoutRow>>;
  readonly closed: boolean;
  /** Rows that do not say what became of their item. */
  readonly wrong: readonly string[];
  /** Cancelled rows that hold something other than what their item had said when the window closed. */
  readonly stale: readonly string[];
  /** The items that answered before the window closed, and what the fan's record and the step after it make of them. */
  readonly inTime: readonly string[];
  readonly counted: number | undefined;
  readonly fed: readonly string[] | undefined;
  /** Items with no row, though the window that has to judge them is gone. */
  readonly unjudged: readonly string[];
  readonly cancelled: readonly string[];
  readonly killed: readonly string[];
};
type App = {
  readonly run: RunHost;
  readonly driver: Driver;
  /** When the fan's drain window closes, once a commit has opened it: the store forgets it with the window. */
  windowClosesMs: number;
  closes: string | undefined;
};

/** A driver whose wake may be left standing at a stop while the world moves. */
class Driver {
  #wake: Promise<unknown> | undefined;
  #stops = false;
  #go = (): void => {};
  #stopped = (): void => {};
  readonly #moment: Moment = () => this.#stops ? new Promise((go) => { this.#go = go; this.#stopped(); }) : Promise.resolve();

  /** On to its next stop, or through its commit. A wake begins when none is in hand. */
  async drive(run: RunHost, stops: boolean): Promise<void> {
    this.#stops = stops;
    const stop = new Promise<void>((resolve) => { this.#stopped = resolve; });
    if (this.#wake === undefined) this.#wake = run.wake(false, this.#moment).then(() => { this.#wake = undefined; });
    else this.#go();
    await Promise.race([stop, this.#wake]);
  }

  /** A wake is in hand, so the clock moves by milliseconds: that is how long a wake takes. */
  get stands(): boolean { return this.#wake !== undefined; }

  /** Dies where it stands, or on the way into the commit of a wake it had yet to begin. */
  async die(run: RunHost): Promise<void> {
    if (this.#wake === undefined) await run.wake(true);
    this.#wake = undefined;
  }
}

/** Items the fan's record got wrong: an answer given before the window closed is kept, a later one is not. */
function misjudged({ run, windowClosesMs }: App): string[] {
  const record = JSON.stringify(run.checkpoint.records["fan" as keyof typeof run.checkpoint.records]);
  if (record === undefined) return [];
  return run.children.filter(({ key, end }) => nodeOf(key) === "fan" && end?.settled.status === "done"
    && record.includes(`"${key}"`) !== end.atMs < windowClosesMs).map(({ key }) => key);
}

function fanOf({ run: { checkpoint, children }, windowClosesMs }: App): Snap["fan"] {
  const tables = checkpoint as unknown as {
    readonly records: { readonly fan?: { readonly output: { readonly all_results: readonly FanoutRow[]; readonly failed_items?: number; readonly cancelled_items?: number | null } } };
    readonly rows: { readonly fan?: Readonly<Record<string, FanoutItem>> };
    readonly drain: { readonly fan?: object };
  };
  const record = tables.records.fan;
  const rows = record?.output.all_results.map((row, index) => [String(index), row] as const)
    ?? Object.entries(tables.rows.fan ?? {}).flatMap(([index, row]) => "kind" in row ? [[index, fanoutWireRow(row)] as const] : []);
  const wrong = rows.filter(([index, row]) => {
    const end = children.find(({ key }) => key === `fan#${index}`)?.end;
    const cancelled = row.error_class === "cancelled" && row.cancel_evidence !== undefined;
    if (row.item !== ITEMS[Number(index)]) return true;
    if (end === undefined || end.atMs >= windowClosesMs) return !cancelled;
    return end.settled.status === "done" ? row.status !== "done" : row.error_class !== "crashed";
  });
  const stale = rows.filter(([index, row]) => {
    const end = children.find(({ key }) => key === `fan#${index}`)?.end;
    return row.cancel_evidence !== undefined && (end === undefined || end.atMs >= windowClosesMs)
      && (row.output !== undefined || row.cancel_evidence.log_bytes !== FIRST_WORDS.length);
  });
  const inTime = children.filter(({ key, end }) => nodeOf(key) === "fan" && end?.settled.status === "done" && end.atMs < windowClosesMs)
    .map(({ key }) => key).sort();
  const failed = record?.output.failed_items;
  const last = children.find(({ key }) => nodeOf(key) === "last")?.launch;
  const items = last?.kind === "agent" ? /^fan\.items\n```json\n([\s\S]*?)\n```/mu.exec(last.input.prompt)?.[1] : undefined;
  const has = new Set(rows.map(([index]) => `fan#${index}`));
  const unjudged = record !== undefined || tables.drain.fan !== undefined || windowClosesMs === Infinity ? []
    : checkpoint.live.filter((key) => nodeOf(key) === "fan" && !has.has(key));
  return { rows: Object.fromEntries(rows), closed: record !== undefined, unjudged,
    cancelled: rows.filter(([, row]) => row.error_class === "cancelled").map(([index]) => `fan#${index}`),
    wrong: wrong.map(([index, row]) => `fan#${index} ${JSON.stringify(row)}`),
    stale: stale.map(([index, row]) => `fan#${index} ${JSON.stringify(row)}`),
    inTime,
    counted: failed === undefined ? undefined : ITEMS.length - failed - (record?.output.cancelled_items ?? 0),
    fed: items === undefined ? undefined : (JSON.parse(items) as readonly ({ readonly n: string } | null)[]).map((answer) => answer?.n ?? "nothing"),
    killed: children.filter((child) => child.killed === true).map((child) => child.key) };
}

const run = host<App, Act, null, Snap>({
  open: async () => {
    const app = new RunHost(PLAN);
    return { run: app, driver: new Driver(), windowClosesMs: Infinity, closes: await app.closes((child) => answered(child.key)) };
  },
  act: async (app, act) => {
    if (act.op === "end") {
      if (act.how === "lost") app.run.lose(act.key, "died");
      else app.run.end(act.key, act.how === "done" ? answered(act.key) : DIED);
    } else if (act.op === "say") app.run.say(act.key, answered(act.key));
    else if (act.op === "tick") app.run.nowMs += act.ms;
    else if (act.op === "die") await app.driver.die(app.run);
    else await app.driver.drive(app.run, act.op === "look");
    app.windowClosesMs = Object.values(app.run.checkpoint.drain)[0]?.deadlineMs ?? app.windowClosesMs;
    // Played out when a wake is over: a child whose row is already cancelled hangs in it, so the run closes only when it is killed.
    if (!["end", "say", "tick"].includes(act.op) && !app.driver.stands) {
      const { cancelled } = fanOf(app);
      app.closes = await app.run.closes(({ key }) => cancelled.includes(key) ? undefined : answered(key));
    }
    return null;
  },
  observe: (app) => ({ ...app.run.facts(), closes: app.closes, misjudged: misjudged(app), fan: fanOf(app),
    said: app.run.running().filter(({ said }) => said !== undefined).map(({ key }) => key),
    stands: app.driver.stands, windowOpen: Object.keys(app.run.checkpoint.drain).length > 0 }),
});

export default test<Act, undefined, { run: typeof run }>({
  id: "run-order",
  description: "children end, the driver wakes, stops and dies, and the clock moves, in any order, over a fan with a drain window",
  maxSteps: 32,
  hosts: { run },
  choices: (w): Choice<Act>[] => {
    const { verdict, running: live, said, stands, windowOpen } = w.snapshots.run;
    if (verdict !== undefined) return [];
    // The narrow places are behind an open window: its stragglers still running at its end, and one ending while a wake stands
    // among its reads.
    const [look, tick, done] = stands ? [20, 8, 5] : windowOpen ? [6, 8, 1] : [1, 1, 8];
    return [
      choice<Act>({ op: "wake" }, 3), choice<Act>({ op: "look" }, look), choice<Act>({ op: "die" }),
      ...(stands ? [1] : TICKS_MS).map((ms) => choice<Act>({ op: "tick", ms }, tick)),
      ...live.flatMap((key) => [choice<Act>({ op: "end", key, how: "done" }, done), ...(said.includes(key) ? []
        : [choice<Act>({ op: "say", key }, done), choice<Act>({ op: "end", key, how: "failed" }), choice<Act>({ op: "end", key, how: "lost" })])]),
    ];
  },
  act: (w, act) => { w.hosts.run.send(act); },
  check: (w) => {
    const { running: live, misjudged, fan } = w.snapshots.run;
    checkRun(w.snapshots.run);
    assert(misjudged.length === 0, "window-judges-answers", `kept late or lost in time: ${misjudged.join()}`);
    assert(fan.wrong.length === 0, "row-is-right", fan.wrong.join());
    assert(fan.stale.length === 0, "row-is-the-deadline", `cancelled with what came later, or without what came before: ${fan.stale.join()}`);
    assert(fan.counted === undefined || fan.counted === fan.inTime.length, "late-never-counts", `${String(fan.counted)} counted, in time ${fan.inTime.join()}`);
    assert(fan.fed === undefined || fan.fed.join() === fan.inTime.join(), "late-never-feeds", `handed on ${String(fan.fed?.join())}, in time ${fan.inTime.join()}`);
    assert(!fan.closed || Object.keys(fan.rows).length === ITEMS.length, "one-row-each", `closed over ${JSON.stringify(fan.rows)}`);
    assert(fan.unjudged.length === 0, "window-waits-for-rows", `the window is gone and these have no row: ${fan.unjudged.join()}`);
    assert(fan.killed.every((key) => fan.cancelled.includes(key)), "killed-is-cancelled", `killed ${fan.killed.join()}, recorded ${JSON.stringify(fan.rows)}`);
    assert(!fan.closed || !live.some((key) => nodeOf(key) === "fan"), "closed-fan-is-quiet", `the fan closed over ${live.join()}`);
    assert(new Set(live.map(nodeOf)).size <= WIDTH.nodes, "node-width", `too many nodes at once: ${live.join()}`);
    assert(live.filter((key) => nodeOf(key) === "fan").length <= WIDTH.items, "item-width", `too many items at once: ${live.join()}`);
  },
});
