import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { answerFence } from "../src/engine/answer.ts";
import { runLaunch } from "../src/engine/run-state.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { spoke, tell, view, type Command, type Round, type Run, type StepView } from "../src/index.ts";
import { openLaunch, resumed } from "../src/run.ts";

import { playedOnce, readBack, running, want } from "./support/run-host.ts";
import { NO_FILES } from "./support/simulate.ts";
const SEATS = 2;
const WALL_S = { a: 9, fan: 5, last: 9 } as const;
const wallMsOf = (key: string): number => WALL_S[key.slice(0, key.indexOf("#")) as keyof typeof WALL_S] * 1000;
/** An answer to `a` may need its one correction, and the fan is done without its last item. */
const GRAPH = {
  name: "seats", concurrency: 4, item_concurrency: 3,
  nodes: [
    { id: "a", type: "agent", goal: "do a", timeout: WALL_S.a, retry: { transient: 1, bounded: 1 }, schema: { type: "object", required: ["n"] } },
    { id: "fan", type: "agent", timeout: WALL_S.fan, retry: { transient: 0, bounded: 0 }, fanout: { goal: "do {item}", items: ["p", "q", "r"], quorum: 2 } },
    { id: "last", type: "agent", goal: "do last", after: ["a", "fan"], timeout: WALL_S.last },
  ],
  result: "last",
} as const satisfies JsonObject;
const LAUNCH = runLaunch({ graph: GRAPH }, { model: { provider: "tear", modelId: "tear" }, restartLimit: 1, caps: { maxConcurrency: 4, maxItemConcurrency: 3 } });

const ENDS = ["answers", "garbled", "refused", "lost"] as const;
type End = (typeof ENDS)[number];
type Act =
  | { readonly op: "end"; readonly id: string; readonly how: End }
  /** Another run takes a seat that is free, or gives one back. */
  | { readonly op: "take" | "give" | "wake" }
  | { readonly op: "kill"; readonly step: string }
  | { readonly op: "tick"; readonly s: number }
  | { readonly op: "die"; readonly side: "before" | "after" };
type Snap = { readonly running: readonly string[]; readonly others: number; readonly over: boolean; readonly broken: readonly string[]; readonly closes: string };

class Machine {
  nowMs = 1000;
  stored = "";
  others = 0;
  /** The agents of this run that have a seat, by the key of their prompts. */
  seats: string[] = [];
  readonly rounds = new Map<string, { readonly key: string; readonly text: string; round: Round; how?: End }>();
  readonly inbox: Command[] = [];
  /** No driver is there: the last one died. */
  away = false;
  /** How long each agent has been without a seat that it wanted, how long of that since it last began to wait under the driver
   *  there is, since when it has been one of the run's, and which ones a wake has found with a seat. */
  readonly waitedMs: Record<string, number> = {};
  readonly waitsMs: Record<string, number> = {};
  readonly bornMs: Record<string, number> = {};
  readonly seated = new Set<string>();
  broken: string[] = [];

  constructor() { this.store(openLaunch(LAUNCH, "/run", { nowMs: this.nowMs, draw: () => 0, files: NO_FILES, seats: [] })); }

  run(): Run { return readBack(this.stored); }
  running(): string[] { return running(this.rounds); }

  /** Makes the seats and the rounds what the stored run wants. */
  act(): void {
    const { prompts, queued } = want(this.run());
    const listed = new Set(prompts.map(({ id }) => id));
    for (const [id, sent] of this.rounds) if (sent.round.state === "running" && !listed.has(id)) sent.round = { state: "ended", turns: [], endedAtMs: this.nowMs };
    const owed = [...prompts.map(({ key }) => key), ...queued.map(({ key }) => key)];
    this.seats = this.seats.filter((key) => owed.includes(key));
    for (const key of owed) if (!this.seats.includes(key) && this.seats.length + this.others < SEATS) this.seats.push(key);
    for (const { id, key, text, launch } of prompts) {
      const sent = this.rounds.get(id);
      if (sent !== undefined && sent.text !== text) this.broken.push(`${id} was sent with other words`);
      if (sent !== undefined || !this.seats.includes(key)) continue;
      const garbled = [...this.rounds.values()].findLast((round) => round.key === key)?.how === "garbled";
      if (garbled !== (text !== launch.prompt)) this.broken.push(`${id} is ${garbled ? "not " : ""}asked to correct its answer`);
      this.rounds.set(id, { key, text, round: { state: "running", turns: [] } });
    }
  }

  end(id: string, how: End): void {
    const sent = this.rounds.get(id);
    if (sent?.round.state !== "running") return;
    sent.how = how;
    const says = spoke(how === "answers" ? answerFence({ n: 1 }) : how === "garbled" ? "```json\n{" : "");
    sent.round = {
      state: "ended", endedAtMs: this.nowMs, turns: how === "refused" || how === "lost" ? [] : says,
      ...(how === "refused" ? { death: { kind: "model-error", detail: "error code: 503 - no healthy upstream" } } : {}),
      ...(how === "lost" ? { death: { kind: "interrupted", detail: "restart" } } : {}),
    };
  }

  tick(s: number): void {
    for (const { key } of want(this.run()).queued) {
      this.waitedMs[key] = (this.waitedMs[key] ?? 0) + s * 1000;
      this.waitsMs[key] = this.away ? 0 : (this.waitsMs[key] ?? 0) + s * 1000;
    }
    this.nowMs += s * 1000;
  }

  wake(dies?: "before" | "after"): void {
    if (this.away) this.stored = JSON.stringify(resumed(this.run(), this.nowMs));
    this.away = false;
    this.act();
    const before = this.run();
    if (want(before).result !== undefined) return;
    const host = { nowMs: this.nowMs, draw: () => 0, files: NO_FILES, seats: [...this.seats] };
    const seen = { rounds: Object.fromEntries([...this.rounds].map(([id, { round }]) => [id, round])) };
    const run = tell(before, this.inbox, seen, host);
    if (dies !== "before") {
      if ((want(run).wakeAtMs ?? Infinity) > this.nowMs && JSON.stringify(tell(run, this.inbox, seen, host)) !== JSON.stringify(run)) this.broken.push("the same news twice moved the run");
      this.judge(before, run);
      this.store(run);
    }
    // A seat outlives the driver that took it only with the round it was taken for.
    this.away = dies !== undefined;
    if (this.away) this.seats = this.running().map((id) => this.rounds.get(id)?.key ?? "");
    else this.act();
  }

  store(run: Run): void {
    this.stored = JSON.stringify(run);
    const { prompts, queued } = want(run);
    for (const { key } of [...prompts, ...queued]) this.bornMs[key] ??= this.nowMs;
  }

  /** What a wake made of the run, held against who had a seat and how long each agent had been able to work. */
  judge(before: Run, run: Run): void {
    const [was, is] = [want(before), want(run)];
    const listed = new Set(was.prompts.map(({ id }) => id));
    for (const key of this.seats) this.seated.add(key);
    for (const { id, key } of is.prompts) if (!listed.has(id) && !this.seats.includes(key)) this.broken.push(`${id} is asked without a seat`);
    for (const { key } of is.queued) if (this.seats.includes(key)) this.broken.push(`${key} has a seat and waits for one`);
    if (is.queued.some(({ sinceMs }, at) => sinceMs < (is.queued[at - 1]?.sinceMs ?? 0))) this.broken.push("who has waited longest is not first");
    for (const { key, sinceMs } of is.queued) if (this.nowMs >= sinceMs + wallMsOf(key)) this.broken.push(`${key} waits past its time`);
    if (is.result === undefined && is.wakeAtMs === undefined) this.broken.push("nothing says when to look again");
    // Its window is over at once, so the first wake after its quorum starts no other item of it.
    const served = view(before).steps.find(({ id }) => id === "fan")?.items?.filter(({ state }) => state === "done").length ?? 0;
    for (const { id } of is.prompts) if (/^fan#\d\/1$/u.test(id) && !listed.has(id) && served >= GRAPH.nodes[1].fanout.quorum) this.broken.push(`${id} is asked for a fan-out that is done`);
    const shown = unitsOf(run).flatMap((unit) => "waitsForSeatSinceMs" in unit ? [unit.key] : []);
    if (shown.toSorted().join() !== is.queued.map(({ key }) => key).toSorted().join()) this.broken.push(`the view shows ${shown.join()} without a seat`);
    for (const unit of unitsOf(run)) {
      const { key = "" } = unit;
      if (!("errorClass" in unit) || key === "") continue;
      const waitedMs = this.waitedMs[key] ?? 0;
      const couldWorkMs = this.nowMs - (this.bornMs[key] ?? this.nowMs) - waitedMs;
      if (unit.errorClass === "timeout" && couldWorkMs < wallMsOf(key)) this.broken.push(`${key} is out of time after ${String(couldWorkMs)} ms`);
      if (unit.errorClass === "seat_wait" && (this.waitsMs[key] ?? wallMsOf(key)) < wallMsOf(key)) this.broken.push(`${key} was given up after ${String(this.waitsMs[key])} ms`);
      if (!this.seated.has(key) && (unit.attempts ?? 0) > 0) this.broken.push(`${key} never had a seat, and has ${String(unit.attempts)} attempts`);
    }
    for (const key of Object.keys(this.waitsMs)) if (!is.queued.some((one) => one.key === key)) delete this.waitsMs[key];
  }

  /** How the run ends when from here the others give their seats back and every agent answers. */
  closes(): string {
    return playedOnce({ ...this }, () => this.playedOut());
  }

  private playedOut(): string {
    const rest = Object.assign(Object.create(Machine.prototype) as Machine, structuredClone({ ...this }));
    for (let wakes = 0; wakes < 40; wakes += 1) {
      rest.others = 0;
      rest.act();
      const { result, wakeAtMs = rest.nowMs, queued } = want(rest.run());
      if (result !== undefined) return "over";
      const news = rest.running().length > 0 || queued.some(({ key }) => rest.seats.includes(key));
      for (const id of rest.running()) rest.end(id, "answers");
      if (!news) rest.tick(Math.max(0, (wakeAtMs - rest.nowMs) / 1000));
      rest.wake();
      if (rest.broken.length > 0) return rest.broken.join("; ");
    }
    return "never over";
  }
}

type Unit = StepView | NonNullable<StepView["items"]>[number];
const unitsOf = (run: Run): readonly Unit[] => view(run).steps.flatMap((step): readonly Unit[] => step.items ?? [step]);

export default test<Act, undefined, { machine: ReturnType<typeof machine> }>({
  id: "seats",
  description: "agents that share too few seats with other runs, their rounds, a driver that dies and the clock, in any order",
  maxSteps: 40,
  hosts: { machine: machine() },
  choices: (w): Choice<Act>[] => {
    const { running, others, over } = w.snapshots.machine;
    if (over) return [];
    return [
      choice<Act>({ op: "wake" }, 30), choice<Act>({ op: "die", side: "before" }, 3), choice<Act>({ op: "die", side: "after" }, 3),
      choice<Act>({ op: "take" }, 12), ...(others > 0 ? [choice<Act>({ op: "give" }, 12)] : []),
      ...[1, 3, 9].map((s) => choice<Act>({ op: "tick", s }, s === 9 ? 3 : 10)), ...["a", "fan"].map((step) => choice<Act>({ op: "kill", step })),
      ...running.flatMap((id) => ENDS.map((how) => choice<Act>({ op: "end", id, how }, 5))),
    ];
  },
  act: (w, act) => { w.hosts.machine.send(act); },
  check: (w) => {
    const { broken, closes } = w.snapshots.machine;
    assert(broken.length === 0, "a-seat-before-a-prompt", broken.join("; "));
    assert(closes === "over", "ends-once-there-are-seats", closes);
  },
});

function machine() {
  return host<Machine & { ends?: string }, Act, null, Snap>({
    open: () => new Machine(),
    act: (app, act) => {
      if (act.op === "end") app.end(act.id, act.how);
      else if (act.op === "take") app.others += app.seats.length + app.others < SEATS ? 1 : 0;
      else if (act.op === "give") app.others -= 1;
      else if (act.op === "tick") app.tick(act.s);
      else if (act.op === "kill") app.inbox.push({ id: `c${String(app.inbox.length)}`, do: "kill", step: act.step });
      else {
        app.wake(act.op === "die" ? act.side : undefined);
        app.ends = app.closes();
      }
      return null;
    },
    observe: (app) => ({ running: app.running(), others: app.others, over: want(app.run()).result !== undefined, broken: [...app.broken], closes: app.ends ?? "over" }),
  });
}
