import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { answerFence } from "../src/engine/answer.ts";
import { saidIn } from "../src/engine/evidence.ts";
import { fanoutWireRow, type FanoutItem, type FanoutRow } from "../src/engine/fanout.ts";
import { runLaunch } from "../src/engine/run-state.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { answer, next, spoke, type ChildDeath, type ProbeResult, type Round, type Run, type Turn, type Want } from "../src/index.ts";
import { openLaunch } from "../src/run.ts";

import { playedOnce, readBack, running, want } from "./support/run-host.ts";
import { NO_FILES } from "./support/simulate.ts";
const WALL_S = 20;
const EVERY_S = 3;
const FIRST_WAIT_S = 2;
/** The gate's time runs out in the middle of a check. */
const CHECK_S = 10;
/** An agent, a check and two questions are ready together, and `work` can run beside the check and `also`. */
const GRAPH = {
  name: "whole-run",
  nodes: [
    { id: "first", type: "agent", goal: "answer", timeout: WALL_S, retry: { transient: 1, bounded: 1 }, schema: { type: "object", required: ["n"] } },
    { id: "check", type: "gate", wait: { until_argv: ["true"], wait_s: FIRST_WAIT_S, every_s: EVERY_S, timeout_s: CHECK_S } },
    { id: "ask", type: "gate", question: "go?", options: ["go", "no"], hold_timeout: 10, default_option: "no" },
    { id: "also", type: "gate", question: "and?" },
    { id: "work", type: "agent", goal: "answer", after: ["ask"], timeout: WALL_S, retry: { transient: 1, bounded: 1 } },
    { id: "sign", type: "gate", question: "sign?", after: ["work"] },
    { id: "last", type: "agent", goal: "answer", after: ["first", "check", "also", "sign"] },
  ],
  result: "last",
} as const satisfies JsonObject;
/** An item's wall outlasts the fan's window, and the wait before it is asked again falls across the window's end. */
const FAN = {
  name: "whole-fan",
  nodes: [
    { id: "slow", type: "agent", goal: "answer", timeout: WALL_S },
    { id: "fan", type: "agent", timeout: 8, retry: { transient: 1, bounded: 1 }, fanout: { goal: "do {item}", items: ["p", "q", "r"], quorum: 2, quorum_drain_s: 6 } },
    { id: "next", type: "agent", goal: "answer", after: ["fan"] },
    { id: "last", type: "agent", goal: "answer", after: ["slow", "next"] },
  ],
  result: "last",
} as const satisfies JsonObject;
const launchOf = (graph: JsonObject) => runLaunch({ graph }, { model: { provider: "tear", modelId: "tear" }, restartLimit: 1, caps: { maxConcurrency: 3, maxItemConcurrency: 3 } });

const DOWN: ChildDeath = { kind: "model-error", detail: "error code: 503 - no healthy upstream" };
const TOOL: readonly Turn[] = [
  { role: "assistant", parts: [{ kind: "text", text: "looking" }, { kind: "toolCall" }], answered: true, inputTokens: 0 },
  { role: "tool", parts: [{ kind: "text", text: "ok" }], answered: true, inputTokens: 0 },
];
const ENDS = {
  answers: { says: spoke(answerFence({ n: 1 })) }, garbled: { says: spoke("```json\n{") }, refused: { says: [], death: DOWN }, cut: { says: spoke("so far"), death: DOWN },
  lost: { says: [], death: { kind: "interrupted", detail: "restart" } },
} as const satisfies Record<string, { readonly says: readonly Turn[]; readonly death?: ChildDeath }>;

type Act =
  | { readonly op: "work"; readonly id: string }
  /** The first words of a reply that is not over: what comes next is more of it. */
  | { readonly op: "talk"; readonly id: string }
  | { readonly op: "end"; readonly id: string; readonly how: keyof typeof ENDS }
  | { readonly op: "probe"; readonly id: string; readonly exit: number }
  | { readonly op: "answer"; readonly gate: string; readonly text: string }
  | { readonly op: "wake" }
  | { readonly op: "die"; readonly side: "before" | "after" }
  | { readonly op: "tick"; readonly s: number };
type Snap = {
  readonly running: readonly string[];
  readonly checking: readonly string[];
  readonly gates: readonly string[];
  readonly over: boolean;
  readonly broken: readonly string[];
  /** How the run ends when from here every round answers, every check passes and it is woken only when it asks. */
  readonly closes: string;
};
type Sent = { readonly key: string; readonly text: string; round: Round };

class Driver {
  readonly launch: ReturnType<typeof launchOf>;
  constructor(launch: ReturnType<typeof launchOf>) { this.launch = launch; }
  nowMs = 0;
  /** The document, as a store holds it. */
  stored: string | undefined;
  rounds = new Map<string, Sent>();
  /** The gates a stored document has opened. */
  opened = new Set<string>();
  /** When the check gate opened. */
  openedMs: number | undefined;
  /** Every check a stored document asked for, and when. */
  checks = new Map<string, { readonly askedMs: number; readonly timeoutS: number; result?: ProbeResult }>();
  talks = new Map<string, readonly Turn[]>();
  /** Every reply that had words in it, and when its round ended with it. */
  replies: { readonly key: string; endedAtMs?: number }[] = [];
  given: Record<string, string> = {};
  broken: string[] = [];
  /** The items whose cancelled row was held against what they had said. */
  judged: string[] = [];

  run(): Run { return readBack(this.stored ?? "null"); }
  wanted(): Want | undefined {
    return this.stored === undefined ? undefined : want(this.run());
  }
  running(): string[] { return running(this.rounds); }

  say(id: string, says: readonly Turn[], over?: { readonly death?: ChildDeath }): void {
    const sent = this.rounds.get(id);
    if (sent === undefined || sent.round.state === "ended") return;
    // A reply that is still open takes what comes now, and an answer it ends in is one reply with its first words.
    const [said, ...rest] = says;
    const open = sent.round.turns.at(-1);
    const turns = open?.role === "assistant" && said !== undefined
      ? [...sent.round.turns.slice(0, -1), { ...open, parts: [...open.parts, ...said.parts] }, ...rest] : [...sent.round.turns, ...says];
    this.talks.set(sent.key, turns);
    if (open?.role !== "assistant" && saidIn(says) !== "") this.replies.push({ key: sent.key });
    const last = this.replies.findLast(({ key }) => key === sent.key);
    if (over !== undefined && turns.at(-1)?.role === "assistant" && last !== undefined) last.endedAtMs = this.nowMs;
    sent.round = over === undefined ? { state: "running", turns } : { state: "ended", turns, endedAtMs: this.nowMs, ...over };
  }

  act(): void {
    const wanted = this.wanted();
    if (wanted === undefined) return;
    for (const id of this.running()) if (!wanted.prompts.some((prompt) => prompt.id === id)) this.say(id, [], {});
    for (const { id, key, text } of wanted.prompts) {
      const sent = this.rounds.get(id);
      if (sent !== undefined) {
        if (sent.text !== text) this.broken.push(`${id} was sent with other words`);
        continue;
      }
      if (this.running().some((other) => this.rounds.get(other)?.key === key)) this.broken.push(`${id} while another round of ${key} runs`);
      this.rounds.set(id, { key, text, round: { state: "running", turns: [...this.talks.get(key) ?? [], { role: "user", parts: [{ kind: "text", text }], answered: true, inputTokens: 0 }] } });
    }
  }

  wake(dies?: "before" | "after", twice = true): void {
    if (this.wanted()?.result !== undefined) return;
    this.act();
    const host = { nowMs: this.nowMs, draw: () => 0.5, files: NO_FILES };
    const { prompts: asked = [], waiting = [] } = this.wanted() ?? {};
    const listed = [...asked, ...waiting];
    const seen = {
      // The rounds the document lists and no others: one that knows more would hide what the lists leave out.
      rounds: Object.fromEntries([...this.rounds].flatMap(([id, { round }]) => listed.some((prompt) => prompt.id === id) ? [[id, round]] : [])),
      probes: Object.fromEntries([...this.checks].flatMap(([id, { result }]) => result === undefined ? [] : [[id, result]])),
    };
    const run = this.stored === undefined ? openLaunch(this.launch, "/run", host) : next(this.run(), seen, host);
    if (dies === "before") return;
    const { prompts, probes, gates, held, wakeAtMs, result } = want(run);
    for (const { id } of prompts) if (seen.rounds[id]?.state === "ended") this.broken.push(`${id} has ended, was reported, and is still wanted`);
    if (result === undefined && !held && prompts.length + probes.length === 0 && wakeAtMs === undefined) this.broken.push("nothing runs, and nothing says when to look again");
    if (held && (prompts.length > 0 || probes.length > 0)) this.broken.push("held over something that runs");
    // Told the same again before it asked to be woken, it decides nothing.
    if (twice && (wakeAtMs ?? Infinity) > this.nowMs && JSON.stringify(next(run, seen, host)) !== JSON.stringify(run)) this.broken.push("the same news twice moved the run");
    this.judge(run);
    if (result === undefined) this.opens(run);
    this.stored = JSON.stringify(run);
    if (gates.some(({ id }) => id === "check")) this.openedMs ??= this.nowMs;
    for (const { id, timeoutS } of probes) {
      if (this.checks.has(id)) continue;
      const leftS = (this.openedMs ?? 0) / 1000 + CHECK_S - this.nowMs / 1000;
      if (timeoutS !== Math.min(EVERY_S, leftS)) this.broken.push(`${id} may run for ${String(timeoutS)} s with ${String(leftS)} s left`);
      if (this.nowMs < (this.openedMs ?? Infinity) + FIRST_WAIT_S * 1000) this.broken.push(`${id} asked before the first wait was over`);
      const before = [...this.checks.values()].at(-1);
      if (before !== undefined && (before.result === undefined || this.nowMs < before.askedMs + EVERY_S * 1000)) this.broken.push(`${id} asked before its time`);
      this.checks.set(id, { askedMs: this.nowMs, timeoutS });
    }
    const late = this.nowMs - (this.openedMs ?? Infinity) >= CHECK_S * 1000 && gates.some(({ id }) => id === "check");
    if (late && (wakeAtMs ?? Infinity) > this.nowMs) this.broken.push("the check gate is open past its deadline, and nothing says to look");
    if (dies === undefined) this.act();
  }

  /** A cancelled row holds what its item had said when it was written, and a fan that is recorded has no item left. */
  judge(run: Run): void {
    type Fan = { readonly records: { readonly fan?: { readonly output: { readonly all_results: readonly FanoutRow[] } } }; readonly rows: { readonly fan?: Readonly<Record<string, FanoutItem>> }; readonly drain: { readonly fan?: { readonly deadlineMs: number } } };
    const { records, rows } = run.wave as unknown as Fan;
    if (records.fan !== undefined && want(run).prompts.some(({ key }) => key.startsWith("fan#"))) this.broken.push("an item is asked for after its fan is recorded");
    const written = records.fan?.output.all_results.entries()
      ?? Object.entries(rows.fan ?? {}).flatMap(([index, row]) => "kind" in row ? [[index, fanoutWireRow(row)] as const] : []);
    for (const [index, { cancel_evidence: evidence }] of written) {
      const key = `fan#${String(index)}`;
      if (evidence === undefined || this.judged.includes(key)) continue;
      this.judged.push(key);
      // A fan is recorded in the wake that cancels its last item only when that item ended before the window closed.
      const deadlineMs = records.fan === undefined ? Infinity : (this.run().wave as unknown as Fan).drain.fan?.deadlineMs ?? Infinity;
      const said = this.replies.some((reply) => reply.key === key && (reply.endedAtMs ?? -Infinity) < deadlineMs);
      if (said !== evidence.log_bytes > 0) this.broken.push(`${key} had said ${said ? "something" : "nothing"}, recorded ${JSON.stringify(evidence)}`);
    }
  }

  /** Time passes, and a check that is still running when its own is up is ended. */
  tick(s: number): void {
    this.nowMs += s * 1000;
    for (const check of this.checks.values()) {
      if (check.askedMs + check.timeoutS * 1000 <= this.nowMs) check.result ??= { lastExit: null, stdoutTail: "", stderrTail: "timed out" };
    }
  }

  /** A gate opens in the wake that makes it ready, whatever else runs. */
  opens(run: Run): void {
    const { gates, records } = want(run);
    const recorded = (id: string) => (records as Readonly<Record<string, { readonly status: string }>>)[id];
    for (const node of this.launch.graph["nodes"] as unknown as typeof GRAPH.nodes) {
      if (node.type !== "gate" || this.opened.has(node.id) || ("after" in node && node.after.some((id) => recorded(id)?.status !== "done"))) continue;
      const open = gates.some(({ id }) => id === node.id) || recorded(node.id) !== undefined;
      if (open) this.opened.add(node.id);
      else this.broken.push(`${node.id} is ready and not open`);
    }
  }

  answer(gate: string, text: string): void {
    const answered = answer(this.run(), gate, text);
    if (!("run" in answered)) return;
    if ((want(answered.run).wakeAtMs ?? Infinity) > this.nowMs) this.broken.push(`${gate} is answered, and nothing says to look`);
    this.stored = JSON.stringify(answered.run);
    this.given[gate] = text;
  }

  closes(): string {
    return playedOnce({ ...this }, () => this.playedOut());
  }

  private playedOut(): string {
    const rest = Object.assign(new Driver(this.launch), structuredClone({ ...this }));
    for (let wakes = 0; wakes < 60; wakes += 1) {
      rest.act();
      const wanted = rest.wanted();
      if (wanted?.result !== undefined) {
        const said = Object.entries(rest.given).filter(([gate, text]) => (wanted.result?.records[gate as never] as { readonly output?: JsonObject } | undefined)?.output?.["answer"] !== text);
        return said.length > 0 ? `lost the answer to ${said.join()}` : "closed";
      }
      const news = wanted?.prompts.length !== 0 || rest.checks.size > 0 && [...rest.checks.values()].at(-1)?.result === undefined;
      for (const id of rest.running()) rest.say(id, ENDS.answers.says, {});
      for (const check of rest.checks.values()) check.result ??= { lastExit: 0, stdoutTail: "", stderrTail: "" };
      if (wanted?.held === true) for (const { id } of wanted.gates) rest.answer(id, "go");
      else if (wanted !== undefined && !news) rest.tick(Math.max(0, ((wanted.wakeAtMs ?? 0) - rest.nowMs) / 1000));
      rest.wake(undefined, false);
      if (rest.broken.length > 0) return rest.broken.join();
    }
    return "never closes";
  }
}

const driverOf = (graph: JsonObject) => host<Driver & { ends?: string }, Act, null, Snap>({
  open: () => new Driver(launchOf(graph)),
  act: (app, act) => {
    if (act.op === "work") app.say(act.id, TOOL);
    else if (act.op === "talk") app.say(act.id, spoke("on it"));
    else if (act.op === "end") app.say(act.id, ENDS[act.how].says, { ...("death" in ENDS[act.how] ? { death: (ENDS[act.how] as { death: ChildDeath }).death } : {}) });
    else if (act.op === "probe") {
      const check = app.checks.get(act.id);
      if (check !== undefined) check.result ??= { lastExit: act.exit, stdoutTail: "", stderrTail: "" };
    } else if (act.op === "answer") app.answer(act.gate, act.text);
    else if (act.op === "tick") app.tick(act.s);
    else app.wake(act.op === "die" ? act.side : undefined);
    // Played out when the store may have moved and not at every act.
    if (act.op === "wake" || act.op === "die" || act.op === "answer") app.ends = app.closes();
    return null;
  },
  observe: (app) => {
    const wanted = app.wanted();
    return {
      running: app.running(), checking: [...app.checks].flatMap(([id, { result }]) => result === undefined ? [id] : []),
      gates: wanted?.gates.flatMap(({ id, wait }) => wait === undefined ? [id] : []) ?? [], over: wanted?.result !== undefined,
      broken: [...app.broken], closes: app.ends ?? "closed",
    };
  },
});

const ordered = (graph: JsonObject & { readonly name: string }) => test<Act, undefined, { driver: ReturnType<typeof driverOf> }>({
  id: graph.name,
  description: "a run through core's public functions, its rounds, checks, answers, wakes, deaths and clock in any order",
  maxSteps: 40,
  hosts: { driver: driverOf(graph) },
  choices: (w): Choice<Act>[] => {
    const { running, checking, gates, over } = w.snapshots.driver;
    if (over) return [];
    return [
      choice<Act>({ op: "wake" }, 10), choice<Act>({ op: "die", side: "before" }), choice<Act>({ op: "die", side: "after" }),
      ...[1, EVERY_S, WALL_S].map((s) => choice<Act>({ op: "tick", s }, s === WALL_S ? 1 : 2)),
      ...running.flatMap((id) => [choice<Act>({ op: "work", id }, 2), choice<Act>({ op: "talk", id }), ...(Object.keys(ENDS) as (keyof typeof ENDS)[]).map((how) => choice<Act>({ op: "end", id, how }, how === "answers" ? 4 : 1))]),
      ...checking.flatMap((id) => [choice<Act>({ op: "probe", id, exit: 0 }), choice<Act>({ op: "probe", id, exit: 1 }, 3)]),
      ...gates.flatMap((gate) => ["go", "perhaps"].map((text) => choice<Act>({ op: "answer", gate, text }, 2))),
    ];
  },
  act: (w, act) => { w.hosts.driver.send(act); },
  check: (w) => {
    const { broken, closes } = w.snapshots.driver;
    assert(broken.length === 0, "asks-for-what-is-owed", broken.join("; "));
    assert(closes === "closed", "closes-when-woken-as-asked", closes);
  },
});

export default ordered(GRAPH);
export const fan = ordered(FAN);
