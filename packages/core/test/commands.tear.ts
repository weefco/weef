import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { answerFence } from "../src/engine/answer.ts";
import { runLaunch } from "../src/engine/run-state.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { hostEnv, amendment, spoke, tell, view, type Command, type ProbeResult, type Round, type Run } from "../src/index.ts";
import { openLaunch } from "../src/run.ts";

import { readBack, running, want } from "./support/run-host.ts";
import { agent, NO_FILES } from "./support/simulate.ts";
const GRAPH = {
  name: "told", concurrency: 3, item_concurrency: 2,
  nodes: [agent("a"), agent("fan", { fanout: { goal: "do {item}", items: ["p", "q", "r"], quorum_mode: "all" } }),
    agent("tally", { after: ["fan"], consolidate: { from: "fan", batch: 1 } }), agent("b", { after: ["a"] }),
    { id: "x", type: "exec", argv: ["/bin/sh", "-c", "do x"], parse: "json", after: ["a"] }, agent("last", { after: ["b", "fan", "tally", "x"] })],
  result: "last",
} as const satisfies JsonObject;
/** A run that soon comes to its `on_exit` step, and is told things then too. */
const SHORT = { name: "short", nodes: [agent("a"), agent("bye")], on_exit: "bye" } as const satisfies JsonObject;
const launchOf = (graph: JsonObject) => runLaunch({ graph }, { model: { provider: "tear", modelId: "tear" }, restartLimit: 1, caps: { maxConcurrency: 3, maxItemConcurrency: 3 } });
const ENV = { ...hostEnv(), serves: { exec: true } } as const;

/** What of a step an owner edits here. */
type Goal = { readonly id: string; goal: string; readonly fanout?: { goal: string }; readonly argv?: string[]; readonly consolidate?: unknown };
const goalOf = ({ goal, fanout, argv }: Goal): string => argv?.[2] ?? fanout?.goal ?? goal;
const FAN = "fan";
const FOLD = "tally";
/** Which answer of its item a batch folded: which item, and which of the answers it has given. */
type Fold = { readonly index: number; readonly gen: number };
/** The answers a batch prompt asked the fold step to fold, each as it stood then. A prompt that is no batch holds none. */
function batchOf(prompt: string): readonly Fold[] | undefined {
  const at = prompt.indexOf("## Batch ");
  const from = at < 0 ? -1 : prompt.indexOf("```json\n", at);
  const to = from < 0 ? -1 : prompt.indexOf("\n```", from);
  if (at < 0 || !/^## Batch \d+ /u.test(prompt.slice(at)) || from < 0 || to < 0) return undefined;
  const rows = JSON.parse(prompt.slice(from + "```json\n".length, to)) as { readonly index: number; readonly output?: { readonly gen?: number } }[];
  return rows.map((row) => ({ index: row.index, gen: row.output?.gen ?? 0 }));
}
/** What an agent has said, and how many tokens it has used by then. */
const says = (text: string, tokens: number): Round["turns"] => spoke(text).map((turn) => ({ ...turn, inputTokens: tokens }));
/** What a command leaves that printed this. */
const left = (text: string, exit: number): ProbeResult =>
  ({ lastExit: null, stdoutTail: "", stderrTail: "", command: { kind: "ran", exit, timedOut: false, durationMs: 1, stdout: { bytes: text.length, head: text }, stderr: { bytes: 0, head: "" } } });
type Telling = "stop" | "retry" | "retry whole" | "amend" | `kill ${string}` | `edit ${string}`;
type Act =
  | { readonly op: "end"; readonly id: string; readonly dies: boolean }
  | { readonly op: "exit"; readonly id: string; readonly code: 0 | 1 }
  | { readonly op: "tell"; readonly what: Telling }
  | { readonly op: "wake" }
  | { readonly op: "die"; readonly side: "before" | "after" };
type Snap = {
  readonly running: readonly string[]; readonly commanding: readonly string[]; readonly told: number; readonly broken: readonly string[];
  readonly closes: string;
  /** What is recorded of every step that has a record. */
  readonly records: Readonly<Record<string, { readonly status: string; readonly output?: unknown }>>;
  /** The answers every batch of the fold step was asked to fold, in the order the batches were asked. */
  readonly asked: readonly (readonly Fold[])[];
  /** The answer each served item of the fan-out holds now, and which answer of it that is. */
  readonly answers: readonly Fold[];
  /** Whether a whole retry is the last command the run took. */
  readonly whole: boolean;
};

class Owner {
  nowMs = 1000;
  stored = "";
  readonly rounds = new Map<string, { readonly key: string; readonly text: string; round: Round; used: number }>();
  /** The commands that the driver there is has started, and what each has left once it is gone. */
  readonly commands = new Map<string, { readonly step: string; readonly text: string; left?: ProbeResult }>();
  readonly inbox: Command[] = [];
  /** What the store said of each command when it first said something. */
  readonly receipts = new Map<string, string>();
  readonly broken: string[] = [];
  /** The answers every batch of the fold step was asked to fold, in the order the batches were asked. */
  readonly asked: (readonly Fold[])[] = [];
  /** The ids of the prompts of the fold step that are recorded in `asked`. */
  readonly told = new Set<string>();
  /** Which command id was given which telling, in order. */
  readonly kinds = new Map<string, Telling>();
  /** Whether a whole retry is the last command the run took. */
  whole = false;
  edits = 0;
  /** Which answer of its item each item of the fan-out has given last. */
  gens: number[] = [];

  constructor(graph: JsonObject) {
    this.save(openLaunch(launchOf(graph), "/run", this.host()));
    this.act();
  }

  run(): Run { return readBack(this.stored); }
  /** What the fan-out holds now: the answer of each item whose row stands, and which answer it is. */
  answers(): readonly Fold[] {
    type Row = { readonly status?: string; readonly output?: { readonly gen?: number } | null };
    const record = (this.run().wave.records as Record<string, { readonly output?: { readonly all_results?: readonly Row[] } }>)[FAN];
    return (record?.output?.all_results ?? []).flatMap((row, index) => row.status === "done" && row.output?.gen !== undefined ? [{ index, gen: row.output.gen }] : []);
  }
  running(): string[] { return running(this.rounds); }
  commanding(): string[] { return [...this.commands].flatMap(([id, command]) => command.left === undefined ? [id] : []); }
  host() { return { nowMs: this.nowMs, draw: () => 0, files: NO_FILES }; }

  tell(what: Telling): void {
    const id = `c${String(this.inbox.length)}`;
    this.kinds.set(id, what);
    const [verb, step = ""] = what.split(" ");
    if (verb === "stop" || verb === "retry") this.inbox.push({ id, do: verb, ...(step === "whole" ? { whole: true } : {}) });
    else if (verb === "kill") this.inbox.push({ id, do: "kill", step });
    else {
      // It is judged against the run as it is now, and carried out against the run as it is then.
      const graph = structuredClone(this.run().launch.graph) as unknown as { nodes: Goal[] };
      this.edits += 1;
      const edited = graph.nodes.find(({ id: one }) => verb === "edit" && one === step);
      const goal = `do ${step}, edit ${String(this.edits)}`;
      if (edited?.argv !== undefined) edited.argv[2] = goal;
      else if (edited !== undefined) (edited.fanout ?? edited).goal = goal;
      const door = amendment(this.run(), graph, { env: ENV });
      if ("refused" in door) this.broken.push(`the door refused an amendment: ${door.refused.error}`);
      else this.inbox.push({ id, do: "amend", launch: door.launch, accept: door.discarded });
    }
  }

  end(id: string, dies: boolean): void {
    const sent = this.rounds.get(id);
    if (sent?.round.state !== "running") return;
    // An item of the fan-out that answered again is an answer of another age: the next one has the next number.
    const at = /^fan#(\d+)/u.exec(id)?.[1];
    const gen = at === undefined || dies ? undefined : (this.gens[Number(at)] ?? 0) + 1;
    if (at !== undefined && gen !== undefined) this.gens[Number(at)] = gen;
    // One that the run has let go, and whose driver died before it could end it, is heard no more.
    if (want(this.run()).prompts.some((prompt) => prompt.id === id)) sent.used = 5;
    sent.round = { state: "ended", endedAtMs: this.nowMs, turns: says(dies ? "no" : answerFence({ to: sent.text, ...(gen === undefined ? {} : { gen }) }), 5), ...(dies ? { death: { kind: "exit", code: 1, capture: "broke" } } : {}) };
  }

  exit(id: string, code: 0 | 1): void {
    const command = this.commands.get(id);
    if (command !== undefined) command.left ??= left(JSON.stringify({ to: command.text }), code);
  }

  wake(dies?: "before" | "after"): void {
    this.act();
    this.nowMs += 1;
    const probes = Object.fromEntries([...this.commands].flatMap(([id, command]) => command.left === undefined ? [] : [[id, command.left]]));
    const seen = { rounds: Object.fromEntries([...this.rounds].map(([id, { round }]) => [id, round])), probes };
    const before = this.run();
    const run = tell(before, this.inbox, seen, this.host());
    if (dies !== undefined) this.commands.clear();
    if (dies === "before") return;
    for (const { id } of want(run).probes) if (id in probes) this.broken.push(`${id} has ended, was reported, and is still wanted`);
    if (JSON.stringify(run) !== JSON.stringify(tell(run, this.inbox, seen, this.host())) && (want(run).wakeAtMs ?? Infinity) > this.nowMs) this.broken.push("the same news twice moved the run");
    for (const { id } of this.inbox) if (run.receipts?.[id] === undefined) this.broken.push(`${id} was told and has no receipt`);
    const [was, is] = [before.wave.records, run.wave.records] as unknown as Record<string, { status: string } | undefined>[];
    const fresh = Object.entries(run.receipts ?? {}).filter(([id]) => before.receipts?.[id] === undefined).map(([, receipt]) => receipt);
    const again = new Set(fresh.flatMap((receipt) => "again" in receipt ? receipt.again.map(String) : []));
    const [had, has] = [before, run].map((one) => [...want(one).prompts, ...want(one).probes].map(({ id }) => id));
    const ended = new Set(fresh.flatMap((receipt) => "ended" in receipt ? (receipt.ended ?? []).map((one) => typeof one === "string" ? one : `${one.step}#${String(one.item ?? 0)}`) : []));
    for (const id of has ?? []) if (had?.includes(id) && ended.has(id.split(/[@/]/u)[0] ?? "")) this.broken.push(`${id} was ended by its owner, and is still wanted`);
    for (const [id, record] of Object.entries(was ?? {})) if (!again.has(id) && JSON.stringify(is?.[id]) !== JSON.stringify(record)) this.broken.push(`the record of ${id} changed, and no receipt says so`);
    // A whole retry is the command whose answers the fold must be of, until the run is told something else.
    const freshIds = Object.entries(run.receipts ?? {}).filter(([id]) => before.receipts?.[id] === undefined).map(([id]) => id);
    for (const id of freshIds) {
      const kind = this.kinds.get(id);
      if (kind !== undefined) this.whole = kind === "retry whole";
    }
    this.save(run);
    if (dies === undefined) this.act();
  }

  save(run: Run): void {
    this.stored = JSON.stringify(run);
    for (const [id, receipt] of Object.entries(run.receipts ?? {})) {
      const text = JSON.stringify(receipt);
      if ((this.receipts.get(id) ?? text) !== text) this.broken.push(`the receipt of ${id} changed`);
      this.receipts.set(id, text);
    }
  }

  act(): void {
    const { prompts, probes, result } = want(this.run());
    if (result !== undefined && prompts.length + probes.length > 0) this.broken.push("over, and something is wanted");
    for (const id of this.commanding()) if (!probes.some((probe) => probe.id === id)) this.exit(id, 1);
    for (const { id, gate, argv } of probes) {
      if (this.commands.has(id)) continue;
      if (this.commanding().some((other) => this.commands.get(other)?.step === gate)) this.broken.push(`${id} while an earlier life of it runs`);
      this.commands.set(id, { step: gate, text: argv[2] ?? "" });
    }
    const listed = new Set(prompts.map(({ id }) => id));
    for (const [id, sent] of this.rounds) if (sent.round.state === "running" && !listed.has(id)) sent.round = { state: "ended", turns: [], endedAtMs: this.nowMs };
    for (const { id, key, text } of prompts) {
      const sent = this.rounds.get(id);
      if (sent !== undefined) {
        if (sent.text !== text) this.broken.push(`${id} was sent with other words`);
        continue;
      }
      if (this.running().some((other) => this.rounds.get(other)?.key.split("@")[0] === key.split("@")[0])) this.broken.push(`${id} while an earlier life of it runs`);
      this.rounds.set(id, { key, text, round: { state: "running", turns: says("so far", 2) }, used: 2 });
      const asked = key.startsWith(`${FOLD}#`) ? batchOf(text) : undefined;
      if (asked !== undefined && !this.told.has(id)) {
        this.told.add(id);
        this.asked.push(asked);
      }
    }
  }

  /** How the run ends when from here every agent answers, and its owner does no more than take it up again. */
  closes(): string {
    const rest = Object.assign(Object.create(Owner.prototype) as Owner, structuredClone({ ...this }));
    for (let wakes = 0; wakes < 80; wakes += 1) {
      for (const id of rest.running()) rest.end(id, false);
      for (const id of rest.commanding()) rest.exit(id, 0);
      rest.wake();
      if (rest.broken.length > 0) return rest.broken.join("; ");
      const { result } = want(rest.run());
      if (result?.verdict === "done") return rest.counted() ?? rest.answered();
      if (result?.verdict === "failed") rest.tell("retry");
      if (result?.verdict === "stopped") rest.tell("amend");
    }
    return "never done";
  }

  /** Nothing when the run counts what its agents have used. */
  counted(): string | undefined {
    const [counts, used] = [view(this.run()).spend ?? 0, [...this.rounds.values()].reduce((total, sent) => total + sent.used, 0)];
    return counts === used ? undefined : `the run counts ${String(counts)} tokens, and its agents have used ${String(used)}`;
  }

  /** Every step was last asked what the graph says now, and its answer is the one that is recorded. */
  answered(): string {
    const { launch: { graph }, wave: { records } } = this.run();
    type Row = { readonly item?: string; readonly status: string; readonly output?: unknown };
    const wrong = (graph as unknown as { nodes: Goal[] }).nodes.filter((node) => {
      const { id } = node;
      // A consolidate step answers with a tally, not with a goal. An `on_exit` step fails no run, so nobody asks it again.
      if (node.consolidate !== undefined || id === graph["on_exit"]) return false;
      const record = (records as unknown as Record<string, Row & { readonly output: { readonly all_results?: readonly Row[] } }>)[id];
      // A fan-out may be done without an item that failed.
      const rows: readonly Row[] = record?.output.all_results?.filter(({ status }) => status === "done") ?? (record === undefined ? [] : [record]);
      return rows.length === 0 || !rows.every(({ item = "", output }) => JSON.stringify(output).includes(goalOf(node).replace("{item}", item)));
    });
    return wrong.length === 0 ? "done" : `the answer of ${wrong.map(({ id }) => id).join()} is to an older goal`;
  }
}

const toldOf = (id: string, graph: JsonObject, steps: readonly string[]) => test<Act, undefined, { owner: ReturnType<typeof owner> }>({
  id,
  description: "a run that is stopped, killed in parts, retried and amended, with its drivers dying, in any order",
  maxSteps: 40,
  hosts: { owner: owner(graph) },
  choices: (w): Choice<Act>[] => {
    const { running, commanding, told } = w.snapshots.owner;
    const tellings: readonly Telling[] = told > 8 ? [] : ["stop", "retry", "retry whole", "retry", "amend", ...steps.flatMap((step) => [`kill ${step}`, `edit ${step}`] as const)];
    return [
      choice<Act>({ op: "wake" }, 10), choice<Act>({ op: "die", side: "before" }, 2), choice<Act>({ op: "die", side: "after" }, 2),
      ...running.flatMap((id) => [choice<Act>({ op: "end", id, dies: false }, 5), choice<Act>({ op: "end", id, dies: true })]),
      ...commanding.flatMap((id) => [choice<Act>({ op: "exit", id, code: 0 }, 5), choice<Act>({ op: "exit", id, code: 1 }, 2)]),
      ...tellings.map((what) => choice<Act>({ op: "tell", what }, what === "retry whole" ? 4 : 1)),
    ];
  },
  act: (w, act) => { w.hosts.owner.send(act); },
  check: (w) => {
    const { broken, closes, records, asked, answers, whole } = w.snapshots.owner;
    assert(broken.length === 0, "told-once-and-kept", broken.join("; "));
    assert(closes === "done", "can-still-be-done", closes);
    // After a whole retry, the last batch to fold an item read the answer the item holds now.
    const fold = records[FOLD];
    const fan = records[FAN];
    if (whole && fold?.status === "done" && (fan?.status === "done" || fan?.status === "partial")) {
      const last = new Map<number, number>();
      for (const rows of asked) for (const { index, gen } of rows) last.set(index, gen);
      const stale = answers.filter(({ index, gen }) => last.has(index) && last.get(index) !== gen);
      assert(stale.length === 0, "fold-of-the-answers-that-stand",
        `folded ${JSON.stringify([...last])}, answers ${JSON.stringify(answers)}`);
    }
  },
});

export default toldOf("told", GRAPH, ["a", "fan", "b", "x"]);
export const short = toldOf("told-short", SHORT, ["a", "bye"]);

function owner(graph: JsonObject) {
  return host<Owner & { ends?: string }, Act, null, Snap>({
    open: () => new Owner(graph),
    act: (app, act) => {
      if (act.op === "end") app.end(act.id, act.dies);
      else if (act.op === "exit") app.exit(act.id, act.code);
      else if (act.op === "tell") app.tell(act.what);
      else {
        app.wake(act.op === "die" ? act.side : undefined);
        app.ends = app.closes();
      }
      return null;
    },
    observe: (app) => ({
      running: app.running(), commanding: app.commanding(), told: app.inbox.length, broken: [...app.broken], closes: app.ends ?? "done",
      records: app.run().wave.records as Snap["records"], asked: [...app.asked], answers: app.answers(), whole: app.whole,
    }),
  });
}
