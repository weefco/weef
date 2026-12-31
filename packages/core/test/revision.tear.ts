import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { answerFence } from "../src/engine/answer.ts";
import { runLaunch } from "../src/engine/run-state.ts";
import type { JsonObject, JsonValue } from "../src/grammar/types.ts";
import { amendment, hostEnv, openLaunch, spoke, tell, want, type Command, type Receipt, type Round, type Run } from "../src/index.ts";
import { agent, NO_FILES } from "./support/simulate.ts";

const GRAPH = {
  name: "revision",
  nodes: [agent("a"), { id: "g", type: "gate", question: "go?", options: ["yes", "no"], after: ["a"] }, agent("b", { after: ["g"] }), agent("side")],
  result: "b",
} as const satisfies JsonObject;
const LAUNCH = runLaunch({ graph: GRAPH }, { model: { provider: "tear", modelId: "tear" }, restartLimit: 1, caps: { maxConcurrency: 4, maxItemConcurrency: 4 } });
const ENV = hostEnv();

type Sender = "A" | "B";
type Doing = "amend" | "answer" | "kill a" | "kill side" | "retry";
type Act =
  | { readonly op: "look"; readonly who: Sender }
  | { readonly op: "send"; readonly who: Sender; readonly doing: Doing }
  | { readonly op: "wake" }
  | { readonly op: "end"; readonly id: string };
type Snap = { readonly broken: readonly string[]; readonly atWork: readonly string[]; readonly revision: number; readonly stale: number; readonly accepted: number };

class Senders {
  nowMs = 1000;
  run: Run;
  readonly rounds: Record<string, Round> = {};
  readonly inbox: Command[] = [];
  readonly seen: Record<Sender, number | undefined> = { A: undefined, B: undefined };
  readonly broken: string[] = [];
  stale = 0;
  accepted = 0;
  #commands = 0;
  #edits = 0;

  constructor() {
    this.run = openLaunch(LAUNCH, "/run", this.host);
  }
  get host() { return { nowMs: this.nowMs, draw: () => 0, files: NO_FILES }; }
  revision(): number { return this.run.revision ?? 0; }

  look(who: Sender): void { this.seen[who] = this.revision(); }

  send(who: Sender, doing: Doing): void {
    const revision = this.seen[who];
    const named = (command: Record<string, unknown>): Command => {
      this.#commands += 1;
      return { ...command, ...(revision === undefined ? {} : { revision }), id: `c${String(this.#commands)}` } as Command;
    };
    if (doing === "amend") {
      const graph = structuredClone(this.run.launch.graph) as unknown as { nodes: Record<string, JsonValue>[] };
      this.#edits += 1;
      const target = graph.nodes.find(({ id }) => id === "b") as Record<string, JsonValue>;
      target["goal"] = `do b, edit ${String(this.#edits)}`;
      const door = amendment(this.run, graph, { env: ENV });
      if ("refused" in door) return;
      this.inbox.push(named({ do: "amend", launch: door.launch, accept: graph.nodes.map(({ id }) => String(id)) }));
      return;
    }
    if (doing === "answer") {
      this.inbox.push(named({ do: "answer", gate: "g", value: this.#edits % 2 === 0 ? "yes" : "no" }));
      return;
    }
    if (doing === "kill a") { this.inbox.push(named({ do: "kill", step: "a" })); return; }
    if (doing === "kill side") { this.inbox.push(named({ do: "kill", step: "side" })); return; }
    this.inbox.push(named({ do: "retry" }));
  }

  wake(): void {
    for (const prompt of want(this.run).prompts) this.rounds[prompt.id] ??= { state: "running", turns: [] };
    const batch = this.inbox.splice(0);
    const seen = { rounds: this.rounds };
    const before = this.run;
    const actual = tell(before, batch, seen, this.host);
    // The law, walked command by command: a command sent for the run's revision is carried out or refused on its
    // own merit; one sent for another is refused stale, keeps its receipt, and changes nothing else in the run.
    let at = before.revision ?? 0;
    const staleReceipts: Record<string, Receipt> = {};
    for (const command of batch) {
      const receipt = actual.receipts?.[command.id] as Receipt | undefined;
      if (receipt === undefined) { this.broken.push(`${command.id} has no receipt`); continue; }
      const wrong = command.revision !== undefined && command.revision !== at;
      if (wrong) {
        this.stale += 1;
        const expected: Receipt = {
          refused: "stale_revision",
          why: `the run is at revision ${String(at)}, and this command was sent for revision ${String(command.revision)}`,
          revision: at,
        };
        staleReceipts[command.id] = expected;
        if (JSON.stringify(receipt) !== JSON.stringify(expected)) {
          this.broken.push(`${command.id} was not refused stale as it should be: ${JSON.stringify(receipt)}`);
        }
        continue;
      }
      if ("refused" in receipt) {
        if (receipt.revision !== at) this.broken.push(`${command.id} refused for another reason and changed the revision: ${JSON.stringify(receipt)}`);
      } else {
        this.accepted += 1;
        const moves = command.do === "amend" || command.do === "retry";
        if (moves) at += 1;
        if (receipt.revision !== at) this.broken.push(`${command.id} answered revision ${String(receipt.revision)}, and the run stands at ${String(at)}`);
      }
    }
    if ((actual.revision ?? 0) !== at) this.broken.push(`the run is at revision ${String(actual.revision ?? 0)}, and the commands come to ${String(at)}`);
    // A stale command is refused as every other command is: an unknown kill runs the same refusal path, so the whole
    // document matches except for the receipt's word and why.
    const probeBatch = batch.map((command) => staleReceipts[command.id] === undefined ? command : { do: "kill", step: "__stale__", id: command.id } as Command);
    const expectedProbe = tell(before, probeBatch, seen, this.host);
    const expectedReceipts: Record<string, Receipt> = {};
    for (const id of Object.keys(before.receipts ?? {})) expectedReceipts[id] = expectedProbe.receipts?.[id] as Receipt;
    for (const command of batch) expectedReceipts[command.id] = (staleReceipts[command.id] ?? expectedProbe.receipts?.[command.id]) as Receipt;
    const expected = Object.keys(expectedReceipts).length === 0 ? expectedProbe : { ...expectedProbe, receipts: expectedReceipts };
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      const differing = [...new Set([...Object.keys(actual), ...Object.keys(expected)])].filter((key) => JSON.stringify((actual as Record<string, unknown>)[key]) !== JSON.stringify((expected as Record<string, unknown>)[key]));
      this.broken.push(`a stale command changed the run: ${differing.join(",")}`);
    }
    this.run = actual;
    for (const id of Object.keys(this.rounds)) if (!want(this.run).prompts.some((prompt) => prompt.id === id)) delete this.rounds[id];
    this.nowMs += 1;
  }

  end(id: string): void {
    const round = this.rounds[id];
    if (round?.state !== "running") return;
    this.rounds[id] = { state: "ended", endedAtMs: this.nowMs, turns: spoke(answerFence({ ok: id })) };
    this.nowMs += 1;
  }
}

const senders = host<Senders, Act, null, Snap>({
  open: () => new Senders(),
  act: (app, act) => {
    if (act.op === "look") app.look(act.who);
    else if (act.op === "send") app.send(act.who, act.doing);
    else if (act.op === "end") app.end(act.id);
    else app.wake();
    return null;
  },
  observe: (app) => ({
    broken: [...app.broken], atWork: want(app.run).prompts.map(({ id }) => id), revision: app.revision(), stale: app.stale, accepted: app.accepted,
  }),
});

const DOINGS: readonly Doing[] = ["amend", "answer", "kill a", "kill side", "retry"];
const WHO: readonly Sender[] = ["A", "B"];

export default test<Act, undefined, { senders: typeof senders }>({
  id: "revision",
  description: "two senders holding the revision they read, sending amendments, answers, kills and retries in any order against one writer",
  maxSteps: 40,
  hosts: { senders },
  choices: (w): Choice<Act>[] => {
    const { atWork } = w.snapshots.senders;
    return [
      choice<Act>({ op: "wake" }, 8),
      ...WHO.flatMap((who) => [
        choice<Act>({ op: "look", who }, 3),
        ...DOINGS.map((doing) => choice<Act>({ op: "send", who, doing }, doing === "amend" ? 4 : doing === "answer" ? 3 : 1)),
      ]),
      ...atWork.map((id) => choice<Act>({ op: "end", id }, 3)),
    ];
  },
  act: (w, act) => { w.hosts.senders.send(act); },
  check: (w) => {
    const { broken } = w.snapshots.senders;
    assert(broken.length === 0, "revision-law", broken.join("; "));
  },
});
