// The least an adapter may be, for the model tests that drive a run one act at a time: the stored document, the children prompted,
// the run dir's files and a clock.
import { assert } from "@anomaly/tear/mbt";
import { createHash } from "node:crypto";
import type { ChildLaunch } from "../../src/engine/adapter.ts";
import { answerFence } from "../../src/engine/answer.ts";
import { runLaunch, type RunWave } from "../../src/engine/run-state.ts";
import type { Settled } from "../../src/engine/state.ts";
import { openWave } from "../../src/engine/wakes.ts";
import { answer, next, spoke, want as wantOf, type Prompt, type Round, type Run, type Turn, type Want } from "../../src/index.ts";
import type { JsonObject } from "../../src/grammar/types.ts";
import { openLaunch } from "../../src/run.ts";
import { checkpointOf, submittedGraph, type typedGraph } from "./simulate.ts";

export type Child = {
  readonly key: string;
  readonly launch: ChildLaunch;
  readonly startedAtMs: number;
  /** Its last words, from when they are said: a harness may store them before it stores the end of the round. */
  said?: Settled;
  /** `lost` is a round that was cut off, and why: it left no answer, and its record is a crash. */
  end?: { readonly settled: Settled; readonly atMs: number; readonly lost?: string };
  killed?: true;
  /** The prompt it was sent. A gate is sent none. */
  readonly prompt?: string;
};
/** The graph a run is driven over, and how many nodes and items of one fan it may have running at once. */
type RunPlan = ReturnType<typeof typedGraph> & { readonly width: { readonly nodes: number; readonly items: number } };

/** What every run owes whatever its graph, read off the store and the children. */
export type RunFacts = {
  readonly running: readonly string[];
  readonly started: readonly string[];
  readonly rewritten: readonly string[];
  readonly early: readonly string[];
  readonly stalled: readonly string[];
  readonly verdict: string | undefined;
  /** The verdict this run reaches if every child still running answers and nobody dies again. */
  readonly closes: string | undefined;
};

export const nodeOf = (key: string): string => key.split("#")[0] ?? "";
export const answered = (key: string): Settled => ({ status: "done", output: { n: key } });
export const DIED: Settled = { status: "failed", errorClass: "crashed", error: "died" };

/** What every child says as it starts; one that ends by itself has one more round, its last words. */
export const FIRST_WORDS = "on it";
/** What a round that was cut off leaves of the reply it was in. */
const CUT_OFF: Turn = { role: "assistant", parts: [], answered: false, inputTokens: 0 };

/** Where a wake stands just before it reads a round, stores, ends a child or starts one; the world may move until it answers. */
export type Moment = () => Promise<void>;

/** Far past what any test lets pass, so that no wall falls: `attempt-ladder.tear.ts` has the walls. */
const WALL_S = 1e6;

let last: { readonly stored: string; readonly run: Run } | undefined;
/** The run a store holds, read back once however often a model asks for it: core changes no document it is given. */
export function readBack(stored: string): Run {
  if (last?.stored !== stored) last = { stored, run: JSON.parse(stored) as Run };
  return last.run;
}

const wants = new WeakMap<Run, Want>();
/** What a run wants, worked out once for each document that is held. */
export function want(run: Run): Want {
  const known = wants.get(run) ?? wantOf(run);
  wants.set(run, known);
  return known;
}

const outcomes = new Map<string, unknown>();
/** What `play` comes to from `state`, played once for each state: a model meets about half of its states again. `play` may read
 * nothing that is not in `state`. */
export function playedOnce<T>(state: object, play: () => T): T {
  const text = JSON.stringify(state, (_key, value: unknown) => value instanceof Map || value instanceof Set ? [...value] : value);
  const key = createHash("sha256").update(text).digest("base64");
  if (!outcomes.has(key)) outcomes.set(key, play());
  return outcomes.get(key) as T;
}

export class RunHost {
  readonly plan: RunPlan;
  nowMs = 0;
  verdict: string | undefined;
  stored: string | undefined;
  children: Child[] = [];
  /** The run dir, by the path a node declares. */
  files = new Map<string, string>();
  /** Records a later store changed, and children started before what they wait on had a record. */
  readonly rewritten: string[] = [];
  readonly early: string[] = [];
  /** Wakes that left something to decide and did not ask for another, by the records they stored. */
  readonly stalled: string[] = [];

  constructor(plan: RunPlan) {
    this.plan = plan;
  }

  get checkpoint(): RunWave {
    return this.stored === undefined ? openWave() : checkpointOf(readBack(this.stored));
  }

  running(): Child[] {
    return this.children.filter((child) => child.end === undefined);
  }

  /** A child ends with its verdict; a gate's is the answer a person gave, or its own deadline's, which the document keeps. */
  end(key: string, settled: Settled): void {
    const child = this.running().find((one) => one.key === key);
    if (child === undefined) return;
    child.end = { settled, atMs: this.nowMs };
    const said = settled.output as JsonObject;
    if (child.launch.kind !== "gate" || said["_machine"] !== undefined) return;
    const answered = answer(readBack(this.stored ?? ""), child.launch.input.id, String(said["answer_raw"] ?? said["answer"]));
    if ("refused" in answered) throw new Error(`${key} did not take its answer: ${answered.refused}`);
    this.stored = JSON.stringify(answered.run);
  }

  /** A child says its last words, and the end of its round is yet to come. */
  say(key: string, settled: Settled): void {
    const child = this.running().find((one) => one.key === key);
    if (child !== undefined) child.said = settled;
  }

  /** A child's round is cut off: it crashed, or it was killed. */
  lose(key: string, reason: string): Child | undefined {
    const child = this.running().find((one) => one.key === key);
    if (child !== undefined) child.end = { settled: DIED, atMs: this.nowMs, lost: reason };
    return child;
  }

  /** One wake: what the last store left undone, a look at every round, the document after them, and its store unless the driver
   * dies first; the verdict comes back either way. */
  async wake(dies: boolean, moment: Moment = async () => {}): Promise<string | undefined> {
    if (this.stored !== undefined && this.verdict === undefined) {
      await this.#act(moment);
      if (this.verdict !== undefined) return this.verdict;
    }
    const nowMs = this.nowMs;
    const rounds: Record<string, Round> = {};
    const asked = this.stored === undefined ? [] : want(readBack(this.stored)).prompts;
    for (const { id, key } of asked) rounds[id] = await this.#read(key, moment);
    const host = {
      nowMs, draw: () => 0,
      files: {
        read: (path: string) => {
          const text = this.files.get(path);
          return text === undefined ? undefined : Buffer.from(text);
        },
        count: () => 0,
        answer: () => undefined,
      },
    };
    const run = this.stored === undefined ? this.#open(host) : next(this.#reopened(readBack(this.stored)), { rounds }, host);
    await moment();
    const { result } = want(run);
    if (dies) return result?.verdict;
    // Told the same news again before it asked to be woken, a run has nothing left to decide.
    const quiet = (want(run).wakeAtMs ?? Infinity) > nowMs;
    if (quiet && JSON.stringify(next(run, { rounds }, host).wave) !== JSON.stringify(run.wave)) this.stalled.push(Object.keys(run.wave.records).join());
    for (const [id, record] of Object.entries(this.checkpoint.records)) {
      if (JSON.stringify(record) !== JSON.stringify(run.wave.records[id as keyof typeof run.wave.records])) this.rewritten.push(id);
    }
    this.stored = JSON.stringify(run);
    await this.#act(moment);
    return this.verdict;
  }

  #open(host: Parameters<typeof openLaunch>[2]): Run {
    const { width } = this.plan;
    const graph = submittedGraph(this.plan);
    const nodes = (graph["nodes"] as readonly JsonObject[]).map((node) => node["type"] === "agent" ? { timeout: WALL_S, ...node } : node);
    // The graph asks for the width of the plan itself: one that asks for nothing gets 4, whatever the caps allow.
    return openLaunch(runLaunch({ graph: { concurrency: width.nodes, item_concurrency: width.items, ...graph, nodes } }, {
      model: { provider: "tear", modelId: "tear" }, restartLimit: 0,
      caps: { maxConcurrency: width.nodes, maxItemConcurrency: width.items },
    }), "", host);
  }

  /** A run that is over, as if the store of its end had been lost: what it decides again is what it decided. */
  #reopened({ ended: _ended, ...run }: Run): Run {
    return run;
  }

  /** One round as of one moment: its words, then whether it has ended (which has it read again); the world may move only while it runs. */
  async #read(key: string, moment: Moment): Promise<Round> {
    const child = this.children.find((one) => one.key === key);
    const endOf = async () => {
      if (child?.end === undefined) await moment();
      // A child that has said its last words ends by itself and is waited for, or core would take them for words from before the
      // end of a window.
      if (child?.said !== undefined) this.end(key, child.said);
      return child?.end;
    };
    const words = async (): Promise<readonly Turn[]> => {
      if (child?.end === undefined) await moment();
      if (child?.end?.lost !== undefined) return [...spoke(FIRST_WORDS), CUT_OFF];
      const last = child?.end?.settled ?? child?.said;
      if (last === undefined) return spoke(FIRST_WORDS);
      const { output, error, spend = 0 } = last;
      return [...spoke(FIRST_WORDS), ...spoke(output === undefined ? error ?? "" : answerFence(output)).map((turn) => ({ ...turn, inputTokens: spend }))];
    };
    const turns = await words();
    const end = await endOf();
    if (end === undefined) return { state: "running", turns };
    const detail = end.lost ?? end.settled.error;
    return { state: "ended", turns: await words(), endedAtMs: end.atMs, ...(detail === undefined ? {} : { death: { kind: "interrupted", detail } }) };
  }

  /** Makes true what the stored document wants. */
  async #act(moment: Moment): Promise<void> {
    const { prompts, gates, result } = want(readBack(this.stored ?? ""));
    for (const { key, prompt } of this.running()) {
      if (prompt === undefined || prompts.some(({ id }) => id === prompt)) continue;
      await moment();
      const child = this.lose(key, "aborted");
      if (child !== undefined) child.killed = true;
    }
    const start = async (key: string, launch: ChildLaunch, prompt?: Prompt["id"]): Promise<void> => {
      await moment();
      this.children.push({ key, launch, startedAtMs: this.nowMs, ...(prompt === undefined ? {} : { prompt }) });
      const node = this.plan.graph.nodes.find((one) => one.id === nodeOf(key));
      // A consolidate batch reads items of its fan as they end, so the fan is the one node it does not wait for.
      const from = node?.type === "agent" ? node.consolidate?.from : undefined;
      if ((node?.after ?? []).some((id) => id !== from && !(id in this.checkpoint.records))) this.early.push(key);
    };
    for (const { id, key, launch } of prompts) {
      if (!this.children.some((child) => child.prompt === id)) await start(key, { kind: "agent", input: launch }, id);
    }
    for (const launch of gates) {
      const key = `${launch.id}#0`;
      if (!this.children.some((child) => child.key === key)) await start(key, { kind: "gate", input: launch });
    }
    this.verdict = result?.verdict;
  }

  /** The verdict of the run left to finish: `answer` is what each running child says, or nothing for one that never ends. */
  async closes(answer: (child: Child) => Settled | undefined): Promise<string | undefined> {
    const { plan, nowMs, verdict, stored, files } = this;
    const from = { nowMs, verdict, stored, children: this.children.map((child) => ({ ...child })), files };
    return playedOnce({ plan, from, answers: this.running().map((child) => answer(child) ?? "none") }, async () => {
      const rest = Object.assign(new RunHost(plan), from);
      for (let wakes = 0; wakes < 20 && rest.verdict === undefined; wakes += 1) {
        for (const child of rest.running()) {
          const settled = answer(child);
          if (settled !== undefined) rest.end(child.key, settled);
        }
        await rest.wake(false);
        rest.nowMs += 1000;
      }
      return rest.verdict;
    });
  }

  facts(): Omit<RunFacts, "closes"> {
    return {
      running: this.running().map((child) => child.key),
      started: this.children.map((child) => child.key),
      rewritten: [...this.rewritten],
      early: [...this.early],
      stalled: [...this.stalled],
      verdict: this.verdict,
    };
  }
}

export const running = (rounds: ReadonlyMap<string, { readonly round: Round }>): string[] =>
  [...rounds].flatMap(([id, { round }]) => round.state === "running" ? [id] : []);

export function checkRun({ started, running, rewritten, early, stalled, verdict, closes }: RunFacts): void {
  assert(new Set(started).size === started.length, "started-once", `a child was started twice: ${started.join()}`);
  assert(early.length === 0, "waits-for-after", `started before what it waits on: ${early.join()}`);
  assert(stalled.length === 0, "says-when-to-look", `a wake left work and asked for no other, with records ${stalled.join(" | ")}`);
  assert(rewritten.length === 0, "records-stand", `a committed record changed: ${rewritten.join()}`);
  assert(verdict === undefined || running.length === 0, "closed-is-quiet", `closed over running children: ${running.join()}`);
  assert(closes !== undefined, "always-closes", "the run never closes, though every child answers");
}
