import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { next, openLaunch, want, type ChildDeath, type Host, type Prompt, type PromptLaunch, type Round as Seen, type Run, type Turn } from "../src/index.ts";
import { runLaunch } from "../src/engine/run-state.ts";
import type { NodeRecord } from "../src/engine/state.ts";
import { nodeId } from "../src/grammar/wire.ts";

/** How many round turns a launch allows: a call ceiling leaves one overshoot round. */
const maxTurnsOf = ({ turnCap }: Pick<PromptLaunch, "turnCap">): number | undefined =>
  turnCap === undefined ? undefined : turnCap.value + (turnCap.bound === "apiCalls" ? 1 : 0);

const CAP = { transient: 2, bounded: 2, restart: 2, correction: 1 };
/** Long enough that every transient wait fits inside one wall, so the cap is what stops the ladder. */
const WALL_S = 40;
const DRAW = 0.5;
const NO_DIR = "/nonexistent/weef-attempt-ladder";

type Bounds = { readonly max_turns?: number; readonly max_api_calls?: number; readonly max_input_tokens?: number };
const BOUNDS = {
  none: {}, turns: { max_turns: 2 }, calls: { max_api_calls: 2 }, tokens: { max_input_tokens: 100 }, tie: { max_turns: 2, max_api_calls: 2 },
  both: { max_api_calls: 2, max_input_tokens: 100 }, tightTurns: { max_turns: 1, max_api_calls: 3 }, tightCalls: { max_turns: 3, max_api_calls: 1 },
} as const satisfies Record<string, Bounds>;
type Bound = keyof typeof BOUNDS;

const NO_FILES = { read: () => undefined, count: () => 0, answer: () => undefined };
const hostAt = (nowMs: number): Host => ({ nowMs, draw: () => DRAW, files: NO_FILES });

function runOf(bounds: Bounds, nowMs: number): Run {
  const graph = {
    name: "attempt-ladder",
    nodes: [{
      id: "n", type: "agent", goal: "answer", timeout: WALL_S, retry: { transient: CAP.transient, bounded: CAP.bounded },
      schema: { type: "object", required: ["n"] }, ...bounds,
    }],
    result: "n",
  };
  return openLaunch(runLaunch({ graph }, {
    model: { provider: "tear", modelId: "tear" }, restartLimit: CAP.restart, caps: { maxConcurrency: 1, maxItemConcurrency: 1 },
  }), NO_DIR, hostAt(nowMs));
}

/** `blip` and `limited` die before the provider answers, `cut` after it. `exit` is the child's own non-zero exit. */
const ENDS = ["answer", "garbled", "misfit", "blip", "limited", "cut", "restart", "exit"] as const;
type End = (typeof ENDS)[number];
type Death = "before" | "after" | "killed";
type Act =
  | { readonly op: "declare"; readonly bound: Bound }
  | { readonly op: "work" | "draft"; readonly tokens: number }
  | { readonly op: "wake" }
  | { readonly op: "end"; readonly how: End }
  /** The driver dies on either side of its wake's commit, or with the kill its store owed done and nothing after it. */
  | { readonly op: "die"; readonly at: Death }
  | { readonly op: "tick"; readonly s: number }
  /** The next prompt goes out so long after the wake that asked for it. */
  | { readonly op: "stall"; readonly s: number };
type Rung = keyof typeof CAP | "none";
/** `calls` and `tokens` are what the provider served, `rounds` the commands it ran, `capped` the harness's own counter. */
type Round = {
  worked: boolean; billed: boolean; drafted: boolean; calls: number; tokens: number; rounds: number;
  end?: End | "capped"; walled?: true; killed?: true;
};
type Ask = { readonly rung: Rung | "opening"; readonly atMs: number; readonly dueMs: number; readonly note: string; readonly afterCap: boolean };
type Snap = {
  /** Absent until the trial's first step picks it. */
  readonly bound: Bound | undefined;
  readonly prompt: string;
  /** Rounds asked again though the one before had crossed a ceiling. */
  readonly pastCeiling: number;
  /** Rounds that a wake left running though they had crossed a ceiling. */
  readonly overlooked: number;
  readonly inFlight: boolean;
  readonly last: Round | undefined;
  readonly asks: readonly Ask[];
  readonly overlapped: boolean;
  /** Walls that fell, on a round or on a wait, before the attempt had its declared time. */
  readonly early: readonly number[];
  readonly record: NodeRecord | undefined;
  /** The status this child reaches if its round answers now and nobody dies again. */
  readonly settles: string | undefined;
};

const says = (text: string, answered = true): Turn => ({ role: "assistant", parts: [{ kind: "text", text }], answered, inputTokens: 0 });
const runs = (text: string, exitCode: number, said: Turn["parts"] = [], inputTokens = 0): Turn[] => [
  { role: "assistant", parts: [...said, { kind: "toolCall" }], answered: true, inputTokens },
  { role: "tool", parts: [{ kind: "text", text }], answered: exitCode === 0, inputTokens: 0 },
];
const ANSWER = "```json\n{\"n\": 1}\n```";
const refused = (status: number, message: string): ChildDeath =>
  ({ kind: "model-error", detail: `error code: ${String(status)} - ${message}` });
const DOWN = refused(503, "the provider is down");
const LEAVES: Readonly<Record<End, readonly Turn[]>> = {
  answer: [says(ANSWER)], garbled: [says("```json\n{\"n\": \n```")], misfit: [says("```json\n{\"m\": 1}\n```")],
  blip: [says("", false)], limited: [says("", false)], cut: [says("so far"), says("", false)], restart: [],
  exit: [{ role: "assistant", parts: [{ kind: "other" }], answered: true, inputTokens: 0 }, { role: "tool", parts: [{ kind: "text", text: "error code: 503" }], answered: false, inputTokens: 0 }],
};
const DEATHS: Partial<Record<End, ChildDeath>> = {
  blip: DOWN, cut: DOWN, limited: refused(429, "rate limit reached, try again in 12s"), restart: { kind: "interrupted", detail: "interrupted: host restart" },
  exit: { kind: "exit", code: 7, capture: "error code: 503" },
};
const crossed = ({ calls, tokens }: Round, bounds: Bounds): boolean =>
  calls > (bounds.max_api_calls ?? Infinity) || tokens > (bounds.max_input_tokens ?? Infinity);

/** The rung a lost round may be asked again on: a death after the provider answered needs tool progress. */
function rungOf({ end, walled, worked, billed }: Round): Rung {
  if (!walled && (end === "garbled" || end === "misfit")) return "correction";
  if (!walled && end === "restart") return "restart";
  return worked ? "bounded" : billed || walled ? "none" : "transient";
}

class Child {
  bound: Bound | undefined;
  run = runOf({}, 0);
  /** What the agent was first asked, with the caps its conversation is programmed with. */
  opening = want(this.run).prompts[0];
  pastCeiling = 0;
  overlooked = 0;
  nowMs = 0;
  turns: Turn[] = [];
  last: Round | undefined;
  endedAtMs = 0;
  /** The id of the last prompt that was sent, and whether the document still waits on it. */
  sent: string | undefined;
  admitted = false;
  asks: Ask[] = [];
  overlapped = false;
  sentAtMs = 0;
  stallS = 0;
  /** When the owed re-drive may be sent, and the instant the wall in force is counted from. */
  dueMs = 0;
  wallFromMs = 0;
  early: number[] = [];

  record(): NodeRecord | undefined {
    return want(this.run).records[nodeId("n")];
  }

  inFlight(): boolean {
    return this.admitted && this.last !== undefined && this.last.end === undefined && this.last.killed === undefined;
  }

  declare(bound: Bound): void {
    this.bound = bound;
    this.run = runOf(BOUNDS[bound], this.nowMs);
    this.wallFromMs = this.nowMs;
    [this.opening] = want(this.run).prompts;
  }

  work(draft: boolean, tokens: number): void {
    if (this.last === undefined || !this.inFlight()) return;
    this.turns.push(...runs("ok", 0, draft ? [{ kind: "text", text: ANSWER }] : [], tokens));
    Object.assign(this.last, { worked: true, billed: true, drafted: this.last.drafted || draft });
    this.last.calls += 1;
    this.last.tokens += tokens;
    this.ran(this.last);
  }

  /** A command came back: a round ends there once it has had as many as it was programmed for. */
  ran(round: Round): void {
    round.rounds += 1;
    if (round.rounds >= (maxTurnsOf(this.opening?.launch ?? {}) ?? Infinity)) round.end = "capped";
    this.endedAtMs = this.nowMs;
  }

  end(how: End): void {
    if (this.last === undefined || !this.inFlight()) return;
    this.turns.push(...LEAVES[how]);
    this.last.end = how;
    this.endedAtMs = this.nowMs;
    this.last.calls += LEAVES[how].filter((turn) => turn.role === "assistant" && turn.answered).length;
    if (how === "exit") this.ran(this.last);
    this.last.billed ||= LEAVES[how].some((turn) => turn.role === "assistant" && turn.answered);
    this.last.drafted ||= how === "answer";
  }

  round(): Seen {
    const { sentAtMs } = this;
    if (this.inFlight()) return { state: "running", turns: this.turns, sentAtMs };
    const { end, rounds } = this.last ?? {};
    const death = end === undefined ? undefined : end === "capped" ? { kind: "turn-limit", turns: rounds ?? 0 } as const : DEATHS[end];
    return { state: "ended", turns: this.turns, endedAtMs: this.endedAtMs, death, sentAtMs };
  }

  /** One wake: the kill the stored document still owes, the next document, and the kill that one owes. */
  wake(dies?: Death): void {
    if (this.record() !== undefined) return;
    this.kill();
    if (dies === "killed") return;
    const after = next(this.run, { rounds: this.sent === undefined ? {} : { [this.sent]: this.round() } }, hostAt(this.nowMs));
    if (dies === "before") return;
    const over = this.last !== undefined && this.inFlight() && crossed(this.last, BOUNDS[this.bound ?? "none"]);
    this.store(after);
    if (over && this.record() === undefined) this.overlooked += 1;
    if (dies !== "after") this.kill();
  }

  kill(): void {
    if (this.last === undefined || !this.inFlight() || want(this.run).prompts.some(({ id }) => id === this.sent)) return;
    if (this.nowMs < this.wallFromMs + WALL_S * 1000 && !crossed(this.last, BOUNDS[this.bound ?? "none"])) this.early.push(this.nowMs);
    this.last.killed = true;
  }

  /** The commit: the document, and the prompt it asks for with it. */
  store(after: Run): void {
    this.run = after;
    const { prompts: [prompt] } = want(after);
    if (prompt?.id !== this.sent && this.last !== undefined) {
      // Only its wall ends a round that is still running, or an agent that waits to be asked again.
      const waited = !this.admitted && this.record() !== undefined;
      if (waited && this.nowMs < this.wallFromMs + WALL_S * 1000) this.early.push(this.nowMs);
      if (waited || (this.last.end === undefined && this.last.killed === undefined)) this.last.walled = true;
      if (this.admitted && this.record() === undefined) this.owe(this.last);
      this.admitted = false;
    }
    if (prompt !== undefined && prompt.id !== this.sent) this.ask(prompt);
  }

  /** The document will ask again: when it may, and from when the wall counts. */
  owe(lost: Round): void {
    const rung = rungOf(lost);
    const nth = this.asks.filter((ask) => ask.rung === "transient").length;
    const limited = lost.end === "limited" && !lost.walled;
    const waitS = rung === "bounded" ? (limited ? DRAW * 5 : 5)
      : rung === "transient" ? (limited ? DRAW * 5 * 4 ** nth : 2 * 2 ** nth) : 0;
    this.dueMs = this.nowMs + waitS * 1000;
    // A re-drive after tool progress has the whole wall again, from its prompt; every other prompt goes on under the wall in force.
    if (rung === "bounded") this.wallFromMs = Infinity;
  }

  ask({ id, text }: Prompt): void {
    this.overlapped ||= this.inFlight();
    if (this.last !== undefined && crossed(this.last, BOUNDS[this.bound ?? "none"])) this.pastCeiling += 1;
    const rung = this.last === undefined ? "opening" : rungOf(this.last);
    if (rung === "bounded") this.wallFromMs = this.nowMs;
    // What goes by before the prompt is out is not the agent's.
    this.wallFromMs += this.stallS * 1000;
    this.nowMs += this.stallS * 1000;
    this.stallS = 0;
    this.sentAtMs = this.nowMs;
    this.asks.push({ rung, atMs: this.nowMs, dueMs: this.dueMs, note: text, afterCap: this.last?.end === "capped" });
    this.turns.push({ role: "user", parts: [{ kind: "text", text }], answered: true, inputTokens: 0 });
    this.last = { worked: false, billed: false, drafted: false, calls: 0, tokens: 0, rounds: 0 };
    this.sent = id;
    this.admitted = true;
  }

  settles(): string | undefined {
    const rest = Object.assign(new Child(), structuredClone({ ...this }));
    for (let wakes = 0; wakes < 30 && rest.record() === undefined; wakes += 1) {
      rest.end("answer");
      rest.wake();
      rest.nowMs += 1000;
    }
    return rest.record()?.status;
  }
}

const child = host<Child, Act, null, Snap>({
  open: () => new Child(),
  act: (app, act) => {
    if (act.op === "end") app.end(act.how);
    else if (act.op === "tick") app.nowMs += act.s * 1000;
    else if (act.op === "stall") app.stallS = act.s;
    else if (act.op === "die") app.wake(act.at);
    else if (act.op === "wake") app.wake();
    else if (act.op === "declare") app.declare(act.bound);
    else app.work(act.op === "draft", act.tokens);
    return null;
  },
  observe: (app) => ({
    bound: app.bound, prompt: app.opening?.text ?? "", pastCeiling: app.pastCeiling, overlooked: app.overlooked,
    inFlight: app.inFlight(), last: app.last === undefined ? undefined : { ...app.last }, asks: [...app.asks],
    overlapped: app.overlapped, early: [...app.early], record: app.record(), settles: app.settles(),
  }),
});

export default test<Act, undefined, { child: typeof child }>({
  id: "attempt-ladder",
  description: "a child's rounds work, answer and die, its driver wakes and dies, and the clock moves, in any order",
  maxSteps: 30,
  hosts: { child },
  choices: (w): Choice<Act>[] => {
    const { record, inFlight, last, bound, asks } = w.snapshots.child;
    if (record !== undefined) return [];
    if (bound === undefined) return (Object.keys(BOUNDS) as Bound[]).map((bound) => choice<Act>({ op: "declare", bound }, bound === "none" ? 6 : 1));
    // A garbled or misfit fence after a good one leaves two answers in one reply: the harvest's law, not the ladder's.
    const ends = ENDS.filter((how) => !last?.drafted || (how !== "garbled" && how !== "misfit"));
    // The restart and transient caps are passed only by three such ends in a row, which even weights almost never draw.
    const again = asks.at(-1)?.rung;
    const weights: Partial<Record<End, number>> = { blip: again === "transient" ? 30 : 4, restart: again === "restart" ? 8 : 2 };
    return [
      choice<Act>({ op: "wake" }, 6), ...(["before", "after", "killed"] as const).map((at) => choice<Act>({ op: "die", at })),
      choice<Act>({ op: "tick", s: 1 }), choice<Act>({ op: "tick", s: 5 }, 3), choice<Act>({ op: "tick", s: WALL_S }),
      choice<Act>({ op: "stall", s: 5 }), choice<Act>({ op: "stall", s: WALL_S }),
      ...(inFlight ? [
        ...[0, 40, 101].flatMap((tokens) => [choice<Act>({ op: "work", tokens }, tokens === 0 ? 3 : 1), choice<Act>({ op: "draft", tokens }, tokens === 0 ? 2 : 1)]), ...ends.map((how) => choice<Act>({ op: "end", how }, weights[how] ?? 1)),
      ] : []),
    ];
  },
  act: (w, act) => { w.hosts.child.send(act); },
  check: (w) => {
    const { asks, last, overlapped, early, record, settles, bound, prompt, pastCeiling, overlooked } = w.snapshots.child;
    const bounds: Bounds = BOUNDS[bound ?? "none"];
    const story = asks.map((ask) => `${ask.rung}@${String(ask.atMs)}`).join(" ");
    const spent = (rung: Rung): number => asks.filter((ask) => ask.rung === rung).length;
    assert(spent("transient") <= CAP.transient, "transient-cap", `asked again too often: ${story}`);
    assert(spent("bounded") <= CAP.bounded, "bounded-cap", `asked again too often: ${story}`);
    assert(spent("restart") <= CAP.restart, "restart-cap", `resumed too often: ${story}`);
    assert(spent("correction") <= CAP.correction, "corrected-once", `corrected too often: ${story}`);
    assert(spent("none") === 0, "billed-is-not-free", `a death the provider billed was asked again without tool progress: ${story}`);
    assert(asks.every((ask) => ask.note === prompt ? (ask.rung !== "correction" && ask.rung !== "bounded" || !ask.afterCap) : (ask.rung === "correction" || (ask.rung === "bounded" && ask.afterCap))), "asked-what-is-owed", `the wrong prompt: ${story}`);
    assert(asks.every((ask) => ask.atMs >= ask.dueMs), "backoff-honoured", `asked before the wait ended: ${story}`);
    assert(!overlapped, "one-prompt-in-flight", `asked while a round was running: ${story}`);
    assert(early.length === 0, "full-wall", `its wall fell too early, at ${early.join()}: ${story}`);
    assert(settles !== undefined, "always-settles", "the child never settles, though its round answers");
    assert(pastCeiling === 0, "ceiling-buys-nothing", `a round past its ceiling was asked again: ${story}`);
    assert(overlooked === 0, "ceiling-ends-a-running-round", `a wake left a round running that was past its ceiling: ${story}`);
    assert((last?.rounds ?? 0) <= Math.min(bounds.max_turns ?? Infinity, (bounds.max_api_calls ?? Infinity) + 1), "rounds-are-bounded", JSON.stringify(last));
    if (record === undefined || last === undefined) return;
    const walled = "errorClass" in record && record.errorClass === "timeout";
    // A re-drive is counted when it is owed, so a wall that falls during its wait counts one more than was asked.
    const attempts = "attempts" in record ? record.attempts ?? 0 : 0;
    const unasked = attempts - asks.length;
    assert(unasked === 0 || (unasked === 1 && walled), "attempts-are-prompts", `the record says ${String(attempts)}: ${story}`);
    // A blown ceiling is the child's end even when its wall fell too.
    const over = crossed(last, bounds);
    assert(walled || over || !(last.walled || last.killed), "wall-says-timeout", `${JSON.stringify(record)} over ${JSON.stringify(last)}`);
    assert(!walled || (record.status === "partial") === last.drafted, "wall-keeps-answer", `${record.status} over ${JSON.stringify(last)}`);
    assert(rungOf(last) !== "transient" || spent("transient") === CAP.transient, "refusal-is-retried", `${JSON.stringify(record)} over ${JSON.stringify(last)}: ${story}`);
    const providerFailed = last.end === "blip" || last.end === "limited" || last.end === "cut";
    assert(!providerFailed || last.walled || over || rungOf(last) !== "bounded" || spent("bounded") === CAP.bounded, "progress-is-driven-again", `${JSON.stringify(record)} over ${JSON.stringify(last)}: ${story}`);
    const ceiling = "errorClass" in record && record.errorClass === "ceiling_exceeded";
    assert(ceiling || !over, "ceiling-ends-it", `${JSON.stringify(record)} over ${JSON.stringify(last)}`);
    assert(over || !ceiling, "only-its-own-ceiling-ends-it", `${JSON.stringify(record)} over ${JSON.stringify(last)}: ${story}`);
    if (ceiling) {
      const [key, observed] = last.calls > (bounds.max_api_calls ?? Infinity) ? ["max_api_calls", last.calls] as const : ["max_input_tokens", last.tokens] as const;
      assert(record.status === "failed" && record.output === undefined && record.error?.includes(`${key}=${String(bounds[key])};`) === true && record.error.includes(`=${String(observed)} at the sample`), "ceiling-names-itself", `${JSON.stringify(record)} over ${JSON.stringify(last)}`);
    }
    // The tighter bound is the one that ends a round of commands, and a tie is the round bound's.
    if (last.end === "capped" && !over && !last.walled) {
      assert("errorClass" in record && record.errorClass === "cap_exhausted" && last.rounds === bounds.max_turns && record.error?.includes(`after ${String(last.rounds)} turns`) === true, "cap-names-itself", `${JSON.stringify(record)} over ${JSON.stringify(last)}`);
      assert((record.status === "partial") === last.drafted, "cap-keeps-answer", `${record.status} over ${JSON.stringify(last)}`);
    }
    assert((record.status === "done") === (last.end === "answer" && !last.walled && !over), "answer-is-done", `${record.status} over ${JSON.stringify(last)}`);
  },
});
