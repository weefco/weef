import { createHash } from "node:crypto";
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { gateAnswered, gateAnswerIsMember, gateAutoReleased } from "../src/engine/gate-step.ts";
import type { NodeRecord, Settled } from "../src/engine/state.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { answered, checkRun, DIED, nodeOf, RunHost, type Child, type RunFacts } from "./support/run-host.ts";
import { typedGraph } from "./support/simulate.ts";

const HOLD_S = 5;
const MIN_BYTES = 5;
/** The file each node with a declared effect must leave behind. */
const FILES = { draft: "draft.md", fan: "list.md" } as const;
type Writer = keyof typeof FILES;

/** `review` can become ready on the wake that closes the fan. `ask` takes `ship`, or `why` and `log` behind it. */
const GRAPH = {
  name: "run-shapes",
  nodes: [
    { id: "draft", type: "agent", goal: "write", effects: [{ file: FILES.draft, min_bytes: MIN_BYTES }] },
    { id: "review", type: "agent", goal: "read", after: ["draft"] },
    { id: "fan", type: "agent", fanout: { goal: "do {item}", items: ["p", "q", "r"], quorum_mode: "all" }, effects: [{ file: FILES.fan, min_bytes: MIN_BYTES }] },
    { id: "tally", type: "agent", goal: "fold", after: ["fan"], consolidate: { from: "fan", batch: 2 } },
    { id: "ask", type: "gate", question: "ship?", options: ["ship", "hold"], hold_timeout: HOLD_S, default_option: "hold", after: ["review", "tally"] },
    { id: "ship", type: "agent", goal: "ship", after: ["ask"], when: "out.ask.answer == 'ship'", skip_ok: true },
    { id: "why", type: "gate", question: "why hold?", after: ["ask"], when: "out.ask.answer == 'hold'", skip_ok: true },
    { id: "log", type: "agent", goal: "log", after: ["why"] },
    { id: "last", type: "agent", goal: "answer", after: ["ship", "log"] },
  ],
  result: "last",
} as const satisfies JsonObject;
const PLAN = { ...typedGraph(GRAPH), width: { nodes: 4, items: 2 } };
type Id = (typeof GRAPH)["nodes"][number]["id"];
const ARMS: Record<string, readonly Id[]> = { ship: ["ship"], hold: ["why", "log"] };

const ANSWERS: Partial<Record<Id, readonly string[]>> = { ask: ["ship", "ship: after lunch", "hold", "later"], why: ["not ready"] };
const TEXTS = ["", "abc", "a page", "another page"] as const;

type Act =
  | { readonly op: "write"; readonly file: string; readonly text: (typeof TEXTS)[number] }
  | { readonly op: "end"; readonly key: string; readonly how: "done" | "failed" }
  | { readonly op: "answer"; readonly key: string; readonly text: string }
  | { readonly op: "wake" }
  | { readonly op: "die" }
  | { readonly op: "tick"; readonly s: number };
/** A child as the checks read it: how it ended, and for a batch the items its prompt asked it to fold. */
type Kid = { readonly key: string; readonly end: Settled | undefined; readonly folds: readonly string[] };
type Snap = RunFacts & {
  readonly records: Partial<Record<Id, NodeRecord>>;
  readonly children: readonly Kid[];
  /** What each writer's file held at the commit that recorded the writer. */
  readonly filed: Partial<Record<Writer, string | null>>;
  /** What a closed run decides when it is looked at again. */
  readonly again: string | undefined;
};
type App = { readonly run: RunHost; readonly filed: Partial<Record<Writer, string | null>>; closes: string | undefined };

const recordsOf = (run: RunHost): Snap["records"] => run.checkpoint.records as Snap["records"];

/** How a gate child settles on what an operator typed, or on its hold running out when nobody did. */
function gateSettled({ launch }: Child, text?: string): Settled {
  if (launch.kind !== "gate") throw new Error("only a gate is answered");
  return text === undefined ? gateAutoReleased(launch.input.defaultOption ?? "") : gateAnswered(launch.input.options, text);
}

const ending = (child: Child): Settled => child.launch.kind === "gate" ? gateSettled(child, ANSWERS[nodeOf(child.key) as Id]?.[0]) : answered(child.key);

/** The items a batch was asked to fold, read off its own prompt. */
function folds({ key, launch }: Child): string[] {
  const list = nodeOf(key) === "tally" && launch.kind === "agent" ? /\(indices \[(.+)\]\)/.exec(launch.input.prompt)?.[1] : undefined;
  return list?.split(", ").map((index) => `fan#${index}`) ?? [];
}

const run = host<App, Act, null, Snap>({
  open: async () => {
    const app = new RunHost(PLAN);
    return { run: app, filed: {}, closes: await app.closes(ending) };
  },
  act: async (on, act) => {
    const { run: app, filed } = on;
    if (act.op === "write") app.files.set(act.file, act.text);
    else if (act.op === "end") app.end(act.key, act.how === "done" ? answered(act.key) : DIED);
    else if (act.op === "answer") {
      const gate = app.running().find((child) => child.key === act.key);
      // An answer the gate does not offer is not delivered, and the gate goes on asking.
      if (gate?.launch.kind === "gate" && gateAnswerIsMember(gate.launch.input.options, act.text)) app.end(act.key, gateSettled(gate, act.text));
    } else if (act.op === "tick") {
      app.nowMs += act.s * 1000;
      for (const child of app.running()) {
        if (child.launch.kind === "gate" && app.nowMs >= child.startedAtMs + (child.launch.input.holdTimeoutS ?? Infinity) * 1000) app.end(child.key, gateSettled(child));
      }
    } else {
      await app.wake(act.op === "die");
      // Looked at when the store has moved and not at every act: it plays the rest of the run.
      if (act.op === "wake") on.closes = await app.closes(ending);
      for (const id of ["draft", "fan"] as const) {
        if (recordsOf(app)[id] !== undefined && !(id in filed)) filed[id] = app.files.get(FILES[id]) ?? null;
      }
    }
    return null;
  },
  observe: async ({ run: app, filed, closes }) => ({
    ...app.facts(),
    closes,
    records: recordsOf(app),
    children: app.children.map((child) => ({ key: child.key, end: child.end?.settled, folds: folds(child) })),
    filed: { ...filed },
    again: app.verdict === undefined ? undefined : await app.wake(true),
  }),
});

export default test<Act, undefined, { run: typeof run }>({
  id: "run-shapes",
  description: "files, a consolidate node, a gate and a pruned arm, with children ending, answers, wakes, deaths and the clock in any order",
  maxSteps: 48,
  hosts: { run },
  choices: (w): Choice<Act>[] => {
    const { verdict, running: live, records } = w.snapshots.run;
    if (verdict !== undefined) return [];
    return [
      choice<Act>({ op: "wake" }, 12), choice<Act>({ op: "die" }, 2), choice<Act>({ op: "tick", s: 1 }),
      ...(live.some((key) => nodeOf(key) === "ask") ? [choice<Act>({ op: "tick", s: HOLD_S }, 2)] : []),
      ...(["draft", "fan"] as const).flatMap((id) => TEXTS.map((text) =>
        choice<Act>({ op: "write", file: FILES[id], text }, records[id] === undefined && text.length >= MIN_BYTES ? 4 : 1))),
      ...live.flatMap((key) => ANSWERS[nodeOf(key) as Id]?.map((text) => choice<Act>({ op: "answer", key, text }, 4))
        ?? [choice<Act>({ op: "end", key, how: "done" }, 8), choice<Act>({ op: "end", key, how: "failed" })]),
    ];
  },
  act: (w, act) => { w.hosts.run.send(act); },
  check: (w) => {
    const { records, children, started, filed, verdict, again } = w.snapshots.run;
    checkRun(w.snapshots.run);
    const ended = (key: string): string | undefined => children.find((child) => child.key === key)?.end?.status;
    const items = children.filter((child) => nodeOf(child.key) === "fan");
    const servedItems = items.filter((child) => ended(child.key) === "done").map((child) => child.key);

    const batches = children.filter((child) => nodeOf(child.key) === "tally");
    const folded = batches.flatMap((batch) => batch.folds);
    assert(folded.every((key) => servedItems.includes(key)), "batch-reads-answers", `asked to fold ${folded.join()}, answered ${servedItems.join()}`);
    assert(new Set(folded).size === folded.length, "folded-once", `an item is in two batches: ${folded.join()}`);
    const { tally } = records;
    if (tally?.status === "done") {
      const kept = batches.filter((batch) => ended(batch.key) === "done").flatMap((batch) => batch.folds);
      const { consolidated, missing } = tally.output as { consolidated: number; missing: number[] };
      const lost = items.map((child) => child.key).filter((key) => !kept.includes(key));
      assert(batches.every((batch) => batch.end !== undefined), "tally-waits", "the tally landed before its batches ended");
      assert(folded.length === servedItems.length, "every-answer-is-folded", `folded ${folded.join()}, answered ${servedItems.join()}`);
      assert(consolidated === kept.length && missing.map((index) => `fan#${String(index)}`).join() === lost.sort().join(), "tally-is-true",
        `kept ${kept.join()}, recorded ${JSON.stringify(tally.output)}`);
    }

    for (const id of ["draft", "fan"] as const) {
      const record = records[id];
      if (record === undefined) continue;
      const text = filed[id] ?? undefined;
      const proven = text !== undefined && text.length >= MIN_BYTES;
      const worked = id === "fan" ? servedItems.length >= 2 : ended("draft#0") === "done";
      assert((record.status === "done") === (worked && proven), "done-is-proven", `${id} left ${JSON.stringify(text)}, recorded ${record.status}`);
      const receipt = { file: FILES[id], exists: text !== undefined, bytes: text?.length ?? 0,
        sha256: text === undefined ? null : createHash("sha256").update(text).digest("hex"), ok: proven };
      const receipts = "effectReceipts" in record ? record.effectReceipts : undefined;
      assert(!worked || JSON.stringify(receipts) === JSON.stringify([receipt]), "receipt-is-the-file", `${id} left ${JSON.stringify(text)}, receipted ${JSON.stringify(receipts)}`);
    }

    if (records.ask !== undefined) {
      const { answer } = records.ask.output as { answer: string };
      const given = children.find((child) => child.key === "ask#0")?.end?.output as { answer: string } | undefined;
      assert(answer === given?.answer && answer in ARMS, "answer-stands", `answered ${JSON.stringify(given)}, recorded ${JSON.stringify(records.ask)}`);
      const pruned = ARMS[answer === "ship" ? "hold" : "ship"] ?? [];
      assert(!started.some((key) => pruned.includes(nodeOf(key) as Id)), "pruned-never-starts", `answered ${answer}, started ${started.join()}`);
      assert(pruned.every((id) => (records[id]?.status ?? "skipped") === "skipped"), "pruned-is-skipped", `answered ${answer}, recorded ${JSON.stringify(records)}`);
      // An agent its own `when` pruned is recorded `skipped` and no more; a gate and the nodes behind a pruned arm say why.
      const [why, log] = [records.why, records.log];
      if (why?.status === "skipped") assert(JSON.stringify(why).includes("out.ask.answer == 'hold'"), "skip-says-why", JSON.stringify(why));
      if (log?.status === "skipped") assert(JSON.stringify(log).includes("all deps pruned"), "skip-says-why", JSON.stringify(log));
      assert(verdict === undefined || (ARMS[answer] ?? []).every((id) => started.includes(`${id}#0`)
        || (records[id] === undefined && verdict === "failed")), "answered-arm-runs", `answered ${answer}, started ${started.join()}`);
    }

    if (verdict === undefined) return;
    assert(again === verdict, "verdict-stands", `closed ${verdict}, then decided ${String(again)}`);
    const deaths = children.filter(({ key }) => !["fan", "tally"].includes(nodeOf(key)) && ended(key) === "failed").map(({ key }) => key);
    const unproven = (["draft", "fan"] as const).filter((id) => records[id]?.status === "failed");
    const right = deaths.length === 0 && unproven.length === 0 ? "done" : "failed";
    assert(verdict === right, "right-verdict", `closed ${verdict} over ${JSON.stringify([...deaths, ...unproven])}`);
    assert(verdict === "failed" || records.last?.status === "done", "done-has-a-result", JSON.stringify(records.last));
  },
});
