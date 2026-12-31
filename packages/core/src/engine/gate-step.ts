import { WAIT_CHECK, WAIT_TIMER, WAIT_TIMEOUT_DEFAULT_S } from "../grammar/types.ts";
import type { GateNode, JsonObject } from "../grammar/types.ts";
import type { GateCheckpoint, GateLaunch, ProbeResult } from "./adapter.ts";
import type { Settled } from "./state.ts";
import { elapsedS, msToS, secondsToMs } from "./time.ts";

/** The longest one run of a check may take, in seconds, whatever its cadence. */
const PROBE_BOUND_S = 300;

/** Every field is `| undefined` so `JSON.stringify` drops the ones the node did not declare. */
export function gateInputOf(node: GateNode, runDir: string): GateLaunch {
  return {
    id: node.id,
    cwd: runDir,
    question: node.question,
    options: node.options,
    wait: node.wait,
    holdTimeoutS: node.hold_timeout,
    defaultOption: node.default_option,
  };
}

export function gateAnswered(options: GateLaunch["options"], value: string): Settled {
  return { status: "done", output: gateAnswerFields(options, value) };
}

export function gateAutoReleased(option: string): Settled {
  return { status: "done", output: { answer: option, _machine: "auto_release" } };
}

/** `waited_s` is whole seconds waited, never under the declared value, which may be a fraction. */
function gateTimerReleased(declaredS: number, parkedMs: number, nowMs: number): Settled {
  return {
    status: "done",
    output: { answer: WAIT_TIMER, waited_s: Math.max(declaredS, elapsedS(parkedMs, nowMs)), _machine: true },
  };
}

function gateCheckReleased(probe: ProbeResult, attempt: number, waitedS: number): Settled {
  return {
    status: "done",
    output: {
      answer: WAIT_CHECK,
      attempt,
      waited_s: waitedS,
      last_exit: probe.lastExit,
      stdout_tail: probe.stdoutTail,
      stderr_tail: probe.stderrTail,
      _machine: true,
    },
  };
}

/** The failing record names the attempt run and carries no `error_class`: the wait dying is a node death. */
function gateCheckTimedOut(probe: ProbeResult, attempt: number, heldS: number, lookS: number): Settled {
  return {
    status: "failed",
    output: {
      answer: null,
      wait: "timeout",
      kind: WAIT_CHECK,
      attempt,
      last_exit: probe.lastExit,
      stdout_tail: probe.stdoutTail,
      stderr_tail: probe.stderrTail,
    },
    error: `wait: timed out after ${String(heldS)}s (check, attempt ${String(attempt)})${probe.cutOff === true ? `; the check was cut off after ${String(lookS)}s: check_timeout_s gives it longer` : ""}`,
  };
}

/** A hold only a person can move: no deadline armed, or a deadline still ahead with no `wait` block or `defaultOption`.
 *  A spent deadline is not permanent yet: that wake settles the park into the deadline-less one. */
export function permanentHold(input: GateLaunch, untilMs: number | undefined, nowMs: number): boolean {
  const neverWakes = !gateWakesItself(input);
  return untilMs === undefined || (neverWakes && untilMs > nowMs);
}

/** Whether a gate has a `wait` block or a `defaultOption` to wake it; with neither it moves only on a person's answer. */
export function gateWakesItself({ wait, defaultOption }: Pick<GateLaunch, "wait" | "defaultOption">): boolean {
  return wait !== undefined || defaultOption !== undefined;
}

/** Whether an answer is accepted: with options it must start with a declared option (`option` or `option: detail`); with none any
 * text is taken. */
export function gateAnswerIsMember(options: GateLaunch["options"], value: string): boolean {
  if (options === undefined) return true;
  const text = value.trim();
  for (const option of options) {
    if (text === option || text.startsWith(`${option}:`)) return true;
  }
  return false;
}

/** An option answer commits the option in `answer`, the literal in `answer_raw`, the payload after `:` in `answer_detail` (null if
 * exact); with no options the text is committed untouched. */
function gateAnswerFields(options: GateLaunch["options"], value: string): JsonObject {
  const text = value.trim();
  for (const option of options ?? []) {
    if (text === option) return { answer: option, answer_detail: null, answer_raw: value };
    if (text.startsWith(`${option}:`)) {
      return { answer: option, answer_detail: text.slice(option.length + 1).trim(), answer_raw: value };
    }
  }
  return { answer: value };
}

export function checkDeadlineMs({ wait }: Pick<GateLaunch, "wait">, openedMs: number): number {
  return openedMs + secondsToMs((wait?.kind === WAIT_CHECK ? wait.timeoutS : undefined) ?? WAIT_TIMEOUT_DEFAULT_S);
}

export type GateSeen = {
  /** The accepted answer; one accepted while a check ran goes in with what the check left. */
  readonly answer?: string | undefined;
  /** What the last check left, and when it was asked: the next is due from there. */
  readonly probe?: { readonly left: ProbeResult; readonly askedAtMs: number } | undefined;
};

export type StoredGate = Exclude<GateCheckpoint, { readonly held: "settled" }>;

type GateMove =
  | { readonly kind: "settled"; readonly settled: Settled }
  | {
      readonly kind: "store";
      /** The very object that was handed in when there is nothing new to store. */
      readonly gate: StoredGate;
      /** To run once the store has landed. Wake the gate again with what it left. */
      readonly probe?: { readonly argv: readonly string[]; readonly cwd: string; readonly timeoutS: number };
      /** When to wake it if no answer comes first. Without one, only an answer wakes it. */
      readonly wakeAtMs?: number;
      /** Only a person's answer moves it: waking it at its instant parks it again. */
      readonly held: boolean;
    };

/** A check gate woken with nothing seen asks for its check again. */
export function stepGate(input: GateLaunch, cp: GateCheckpoint, { answer, probe: ran }: GateSeen, nowMs: number): GateMove {
  // A committed record answers every later wake with it, so a re-delivered answer cannot release twice.
  if (cp.held === "settled") return settledBy(cp.result);
  // An answer that landed while the check ran outranks its verdict, unless it names no declared option.
  if (answer !== undefined && (ran === undefined || gateAnswerIsMember(input.options, answer))) {
    return settledBy(gateAnswered(input.options, answer));
  }

  const now = ran?.askedAtMs ?? nowMs;
  const parked = isParked(cp);
  const heldS = Math.max(0, elapsedS(parked ? cp.parkedMs : now, nowMs));
  const holdDeadlineMs = input.holdTimeoutS === undefined
    ? undefined
    : (parked ? cp.parkedMs : now) + secondsToMs(input.holdTimeoutS);
  const expired = holdDeadlineMs !== undefined && now >= holdDeadlineMs;
  /** Re-park or park; a deadline-less re-park keeps the deadline last armed, so a hold with no `default_option` keeps holding. */
  const park = (expiryMs: number | undefined, probe?: GateProbe): GateMove => {
    const armedUntilMs = expiryMs ?? (parked ? cp.armedUntilMs : undefined);
    const fields = {
      parkedMs: parked ? cp.parkedMs : now,
      ...((armedUntilMs === undefined) ? {} : { armedUntilMs }),
    };
    const gate: StoredGate = probe === undefined
      ? { held: "waiting", ...fields }
      : { held: "probing", ...fields, probe };
    const wake = wakeOf(gate, now);
    return { kind: "store", gate, ...wake, held: permanentHold(input, wake.wakeAtMs, now) };
  };

  const wait = input.wait;
  if (wait === undefined) {
    if (expired && input.defaultOption !== undefined) return settledBy(gateAutoReleased(input.defaultOption));
    return park(expired ? undefined : holdDeadlineMs);
  }

  if (wait.kind === WAIT_TIMER) {
    const dueMs = (parked ? cp.parkedMs : now) + secondsToMs(wait.waitS);
    // Woken early it parks again to the same instant: the harness needs a park to store.
    if (!parked || now < dueMs) return park(dueMs);
    return settledBy(gateTimerReleased(wait.waitS, cp.parkedMs, now));
  }

  const everyS = wait.everyS ?? 60;
  const lookS = wait.checkTimeoutS ?? Math.min(everyS, PROBE_BOUND_S);
  const probing = cp.held === "probing" ? cp.probe : undefined;
  const deadlineMs = probing?.deadlineMs ?? checkDeadlineMs(input, now);
  const firstWaitS = wait.waitS ?? 0;
  if (cp.held === "ask" && firstWaitS > 0) {
    // The gate never sleeps past its deadline: a `wait_s` beyond it ends the gate there, with no check run.
    return park(Math.min(now + secondsToMs(firstWaitS), deadlineMs), { attempt: 0, deadlineMs, last: { lastExit: null, stdoutTail: "", stderrTail: "" } });
  }
  // The deadline is read before the next probe: a wake AT the instant fails on the probe already run.
  if (probing !== undefined && now >= deadlineMs) {
    return settledBy(gateCheckTimedOut(probing.last, probing.attempt, heldS, lookS));
  }
  if (ran === undefined) {
    // A check cut at the gate's deadline has not passed, so the wake there fails the gate.
    const timeoutS = Math.min(lookS, msToS(deadlineMs - now));
    return { kind: "store", gate: cp, probe: { argv: wait.untilArgv, cwd: input.cwd, timeoutS }, ...wakeOf(cp, now), held: false };
  }
  const attempt = (probing?.attempt ?? 0) + 1;
  if (ran.left.lastExit === 0) return settledBy(gateCheckReleased(ran.left, attempt, heldS));
  // A final look cut by the deadline says nothing about the check; the attempt before it stands.
  const cutShort = ran.left.lastExit === null && msToS(deadlineMs - now) < lookS;
  // The gate's own time cut it then, and not that of the check.
  const { cutOff: _, ...left } = ran.left;
  const known = cutShort && probing !== undefined && probing.attempt > 0 ? probing
    : { attempt, deadlineMs, last: cutShort ? left : ran.left };
  return park(Math.min(now + secondsToMs(everyS), deadlineMs), known);
}

function isParked(cp: GateCheckpoint): cp is GatePark {
  return cp.held === "waiting" || cp.held === "probing";
}

type GatePark = Extract<GateCheckpoint, { readonly parkedMs: number }>;

function settledBy(settled: Settled): GateMove {
  return { kind: "settled", settled };
}

/** The instant to wake a stored gate at: its armed deadline, unless that is spent. */
function wakeOf(gate: StoredGate, nowMs: number): { readonly wakeAtMs?: number } {
  const armed = isParked(gate) ? gate.armedUntilMs : undefined;
  return armed !== undefined && armed > nowMs ? { wakeAtMs: armed } : {};
}

type GateProbe = Extract<GateCheckpoint, { readonly held: "probing" }>["probe"];
