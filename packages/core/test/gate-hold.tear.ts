import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import type { GateCheckpoint, GateLaunch, ProbeResult } from "../src/engine/adapter.ts";
import { checkDeadlineMs, gateAnswerIsMember, gateInputOf, permanentHold, stepGate, type GateSeen } from "../src/engine/gate-step.ts";
import { openGate } from "../src/engine/wakes.ts";
import type { Settled } from "../src/engine/state.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { startCheck, type Probe } from "../src/run.ts";
import { typedGraph } from "./support/simulate.ts";

/** Every deadline a gate here declares, in seconds, so one long tick passes any of them. */
const WINDOW_S = 5;
const GRAPH = {
  name: "gate-hold",
  nodes: [
    { id: "open", type: "gate", question: "go?" },
    { id: "defaulted", type: "gate", question: "go?", options: ["go", "no"], hold_timeout: WINDOW_S, default_option: "no" },
    { id: "expiring", type: "gate", question: "go?", hold_timeout: WINDOW_S },
    { id: "timer", type: "gate", wait: { wait_s: WINDOW_S } },
    { id: "check", type: "gate", wait: { until_argv: ["true"], every_s: 2, timeout_s: WINDOW_S } },
    { id: "slow", type: "gate", wait: { until_argv: ["true"], every_s: 2 * WINDOW_S, timeout_s: WINDOW_S } },
    { id: "late", type: "gate", wait: { until_argv: ["true"], every_s: 2, wait_s: 2 * WINDOW_S, timeout_s: WINDOW_S } },
    { id: "closed", type: "gate", question: "go?", options: ["go", "no"] },
    { id: "end", type: "agent", goal: "answer", after: ["open", "defaulted", "expiring", "timer", "check", "slow", "late", "closed"] },
  ],
  result: "end",
} as const satisfies JsonObject;
const LAUNCHES = new Map(typedGraph(GRAPH).graph.nodes.flatMap((node): [string, GateLaunch][] =>
  node.type === "gate" ? [[String(node.id), gateInputOf(node, "")]] : []));

/** A member, a member with a scope payload, and a text no closed gate offers. */
const ANSWERS = ["go", "go: after lunch", "perhaps"] as const;
type Answer = (typeof ANSWERS)[number];
/** What a closed gate's record says of each answer it may accept. */
const MEMBERS: Partial<Record<Answer, JsonObject>> = {
  "go": { answer: "go", answer_detail: null, answer_raw: "go" },
  "go: after lunch": { answer: "go", answer_detail: "after lunch", answer_raw: "go: after lunch" },
};

const EXITS = { passes: 0, fails: 1, "cannot start": null, "cut short": null } as const;
type Act =
  | { readonly op: "park"; readonly gate: string }
  | { readonly op: "answer"; readonly text: Answer }
  | { readonly op: "wake" }
  | { readonly op: "die" }
  | { readonly op: "probe"; readonly exit: keyof typeof EXITS }
  | { readonly op: "tick"; readonly s: number };

type Snap = {
  readonly gate: string | undefined;
  readonly due: boolean;
  readonly probing: boolean;
  /** Every record this gate was settled with: one, or a later event changed it. */
  readonly records: readonly Settled[];
  readonly accepted: Answer | undefined;
  readonly refusedMember: boolean;
  readonly lastExit: number | null | undefined;
  /** Seconds from the gate's first park to the wake that settled it. */
  readonly heldS: number;
  /** Seconds that were left of the gate's time when its last check ended. */
  readonly leftS: number;
  /** Seconds from the gate's deadline to the instant its running check is ended. */
  readonly overS: number;
  readonly held: boolean;
  /** What the gate comes to once a restarted driver is past its deadline, no one answers and every probe fails. */
  readonly ends: "settled" | "held" | "neither";
};

class Gate {
  nowMs = 0;
  readonly name: string;
  readonly launch: GateLaunch;
  /** The park as the store holds it, and the instant that park sleeps to. */
  park = JSON.stringify(openGate());
  untilMs: number | undefined;
  firstParkMs: number | undefined;
  settledMs: number | undefined;
  records: Settled[] = [];
  accepted: Answer | undefined;
  refusedMember = false;
  lastExit: number | null | undefined;
  /** The check the stored gate waits for, and when it was asked for. */
  asked: { readonly probe: Probe; readonly nowMs: number } | undefined;
  /** When the driver that runs it will end it. The program is lost with its driver. */
  cutMs: number | undefined;
  leftS = 0;

  constructor(name: string, launch: GateLaunch) {
    this.name = name;
    this.launch = launch;
  }

  /** Whether a wake is owed: at the instant the gate sleeps to, on an answer, or for a check that no driver runs. */
  due(): boolean {
    if (this.records.length > 0) return false;
    if (this.firstParkMs === undefined || this.accepted !== undefined) return true;
    return this.asked !== undefined ? this.cutMs === undefined : this.untilMs !== undefined && this.untilMs <= this.nowMs;
  }

  /** An answer lands on a key that is spent by the wake its park slept to, and unspent before the first park or beside a check. */
  answer(text: Answer): void {
    const open = this.records.length === 0 && this.accepted === undefined
      && (this.firstParkMs === undefined || this.asked !== undefined || !this.due());
    if (!open) return;
    if (this.launch.options === undefined || gateAnswerIsMember(this.launch.options, text)) this.accepted = text;
    else if (text in MEMBERS) this.refusedMember = true;
  }

  wake(dies: boolean): void {
    if (this.asked !== undefined && this.accepted === undefined) {
      if (dies || this.cutMs !== undefined) return;
      const start = startCheck(this.asked.probe, this.nowMs);
      if ("over" in start) this.report(start.over);
      else this.cutMs = this.nowMs + start.timeoutS * 1000;
      return;
    }
    this.step(JSON.parse(this.park), { answer: this.accepted }, dies);
  }

  /** One turn of the loop: a move, the commit of what it moved, the check it asks for. A death loses all three. */
  step(before: GateCheckpoint, seen: GateSeen, dies: boolean): void {
    const move = stepGate(this.launch, before, seen, this.nowMs);
    if (dies) return;
    this.asked = this.cutMs = undefined;
    if (move.kind === "settled") {
      // The commit of a probe's verdict finds the answer that landed first, and the report goes back with it.
      if (seen.probe !== undefined && seen.answer === undefined && this.accepted !== undefined) {
        this.step(before, { ...seen, answer: this.accepted }, dies);
        return;
      }
      this.records.push(move.settled);
      this.settledMs = this.nowMs;
      return;
    }
    if (move.gate !== before) {
      this.park = JSON.stringify(move.gate);
      this.untilMs = move.wakeAtMs;
    }
    this.firstParkMs ??= this.nowMs;
    if (move.probe === undefined) return;
    this.asked = { nowMs: this.nowMs, probe: { id: "", gate: this.launch.id, ...move.probe, deadlineMs: checkDeadlineMs(this.launch, this.firstParkMs) } };
    this.cutMs = this.nowMs + move.probe.timeoutS * 1000;
  }

  exit(how: keyof typeof EXITS): void {
    if (this.cutMs !== undefined) this.report({ lastExit: EXITS[how], stdoutTail: "", stderrTail: "" });
  }

  report(probe: ProbeResult): void {
    if (this.asked === undefined) return;
    this.lastExit = probe.lastExit;
    this.leftS = ((this.firstParkMs ?? 0) - this.nowMs) / 1000 + WINDOW_S;
    this.step(JSON.parse(this.park), { probe: { left: probe, askedAtMs: this.asked.nowMs } }, false);
  }

  /** Time passes, and a probe that is still running when its own is up is ended then. */
  tick(s: number): void {
    const toMs = this.nowMs + s * 1000;
    const endsMs = this.cutMs ?? Infinity;
    if (endsMs <= toMs) {
      this.nowMs = endsMs;
      this.exit("cut short");
    }
    this.nowMs = toMs;
  }

  /** A wake that reaches a gate already settled: the record it holds is the only answer it has. */
  redeliver(seen: GateSeen): void {
    const result = this.records[0];
    if (result === undefined) return;
    const again = stepGate(this.launch, { held: "settled", result }, seen, this.nowMs);
    if (again.kind !== "settled" || JSON.stringify(again.settled) !== JSON.stringify(result)) this.records.push(again as never);
  }

  /** Whether a driver that looks now reports the run held at this gate and leaves. */
  held(): boolean {
    return this.firstParkMs !== undefined && !this.due()
      && permanentHold(this.launch, this.untilMs, this.nowMs);
  }

  ends(): Snap["ends"] {
    const rest = new Gate(this.name, this.launch);
    Object.assign(rest, this, { records: [...this.records], cutMs: undefined });
    for (const _ of ["its first park", "its deadline"]) {
      if (rest.due()) rest.wake(false);
      rest.exit("fails");
      rest.nowMs = Math.max(rest.nowMs, (rest.firstParkMs ?? 0) + WINDOW_S * 1000);
    }
    if (rest.due()) rest.wake(false);
    return rest.records.length > 0 ? "settled" : rest.held() ? "held" : "neither";
  }
}

type App = { gate: Gate | undefined };
const gate = host<App, Act, null, Snap>({
  open: () => ({ gate: undefined }),
  act: (app, act) => {
    if (act.op === "park") app.gate = new Gate(act.gate, LAUNCHES.get(act.gate) as GateLaunch);
    const on = app.gate;
    if (on === undefined || act.op === "park") return null;
    const settled = on.records.length > 0;
    if (act.op === "tick") on.tick(act.s);
    else if (act.op === "answer") {
      if (settled) on.redeliver({ answer: act.text });
      else on.answer(act.text);
    } else if (act.op === "probe") on.exit(act.exit);
    else if (settled) on.redeliver({});
    else if (act.op === "die" && on.cutMs !== undefined) on.cutMs = undefined;
    else on.wake(act.op === "die");
    return null;
  },
  observe: ({ gate: on }) => ({
    gate: on?.name,
    due: on?.due() ?? false,
    probing: on?.cutMs !== undefined,
    records: on?.records ?? [],
    accepted: on?.accepted,
    refusedMember: on?.refusedMember ?? false,
    lastExit: on?.lastExit,
    heldS: ((on?.settledMs ?? 0) - (on?.firstParkMs ?? on?.settledMs ?? 0)) / 1000,
    leftS: on?.leftS ?? 0,
    overS: on?.cutMs === undefined ? 0 : (on.cutMs - (on.firstParkMs ?? 0)) / 1000 - WINDOW_S,
    held: on?.held() ?? false,
    ends: on?.ends() ?? "neither",
  }),
});

export default test<Act, undefined, { gate: typeof gate }>({
  id: "gate-hold",
  description: "one gate of each kind is answered, woken, probed and cut off in any order, and settles once with the answer it was given",
  maxSteps: 16,
  hosts: { gate },
  choices: (w): Choice<Act>[] => {
    const { gate: name, due, probing, records } = w.snapshots.gate;
    if (name === undefined) return [...LAUNCHES].map(([one, { wait }]) => choice<Act>({ op: "park", gate: one }, wait?.kind === "check" ? 3 : 1));
    const settled = records.length > 0;
    return [
      ...ANSWERS.map((text) => choice<Act>({ op: "answer", text })),
      choice<Act>({ op: "tick", s: 1 }, 2), choice<Act>({ op: "tick", s: WINDOW_S }), choice<Act>({ op: "tick", s: WINDOW_S + 1 }, 2),
      choice<Act>({ op: "wake" }, due || settled ? 4 : 1),
      ...(due || probing ? [choice<Act>({ op: "die" }, probing ? 4 : 2)] : []),
      ...(probing ? [choice<Act>({ op: "probe", exit: "passes" }, 3), choice<Act>({ op: "probe", exit: "fails" }, 3), choice<Act>({ op: "probe", exit: "cannot start" })] : []),
    ];
  },
  act: (w, act) => { w.hosts.gate.send(act); },
  check: (w) => {
    const { gate: name, due, probing, records, accepted, refusedMember, lastExit, heldS, leftS, overS, held, ends } = w.snapshots.gate;
    if (name === undefined) return;
    const human = name === "open" || name === "expiring" || name === "closed";
    const [record] = records;
    const said = JSON.stringify(record);
    assert(records.length <= 1, "settles-once", `a settled gate changed its record: ${JSON.stringify(records)}`);
    assert(overS <= 0, "never-late", `a check may run for ${String(overS)}s after the deadline`);
    assert(!refusedMember, "member-is-accepted", "a declared option was refused");
    if (record === undefined) {
      assert(due || probing || held === human, "held-is-reported", `${name} is ${held ? "" : "not "}reported held`);
      assert(ends === (human && accepted === undefined ? "held" : "settled"), "comes-to-its-end", `past its deadline ${name} is ${ends}`);
      return;
    }
    const output = record.output as JsonObject;
    const closed = LAUNCHES.get(name)?.options !== undefined;
    if (accepted !== undefined) {
      const expected = closed ? MEMBERS[accepted] : { answer: accepted };
      assert(record.status === "done" && JSON.stringify(output) === JSON.stringify(expected), "answer-stands", `accepted ${JSON.stringify(accepted)}, recorded ${said}`);
      return;
    }
    assert(record.status === "failed" || output["_machine"] !== undefined, "machine-release-says-so", `no one answered, recorded ${said}`);
    const passed = output["answer"] === "check";
    assert(!passed || lastExit === 0, "check-needs-a-pass", `released on exit ${String(lastExit)}`);
    assert(!passed || leftS >= 0, "never-late", `released by a check that passed ${String(-leftS)}s after the deadline`);
    assert(passed || heldS >= WINDOW_S, "never-early", `${name} ended after ${String(heldS)}s of ${String(WINDOW_S)}: ${said}`);
    assert(output["waited_s"] === undefined || output["waited_s"] === heldS, "waited-is-true", `held ${String(heldS)}s, recorded ${said}`);
  },
});
