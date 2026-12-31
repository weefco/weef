import { correctionPrompt, noParseNote, replyIssues, saysItFailed, schemaRefusalNote, turnLimitPrompt, NO_FENCE_ERROR } from "./answer.ts";
import {
  BOUNDED_CLASSES, deathClass, rateLimitedDeath, settleChild, TRANSIENT_CLASSES,
} from "./children.ts";
import type { AgentLaunch, AttemptCheckpoint } from "./adapter.ts";
import {
  ceilingBlown, metered, reachedProvider, toolProgress, type Harvested, type Round, type RoundEnd, type Turn,
} from "./evidence.ts";
import { cleanSite, deathSite, harvest, type Files } from "./harvest.ts";
import type { ChildDeath, ChildOutcome, Settled } from "./state.ts";
import { secondsToMs } from "./time.ts";

/** Not read from the graph. */
const RETRY_BACKOFF_BASE_S = 2;
const RETRY_BACKOFF_CEILING_S = 30;

const BOUNDED_RETRY_BACKOFF_S = 5;
const RL_BOUNDED_JITTER_CAP_S = 5;

const RL_JITTER_CAPS_S = [5, 20, 80];
const RL_JITTER_CEILING_S = 120;

/** How long an agent waits for a limit whose end nobody named, give or take a fifth. */
const LIMIT_WAIT_S = 300;

function backoffMs(index: number): number {
  return secondsToMs(Math.min(RETRY_BACKOFF_BASE_S * 2 ** index, RETRY_BACKOFF_CEILING_S));
}

/** Full jitter over the caps; the draw is handed in so a replay states the same window. */
function rateLimitedBackoffMs(index: number, draw: number): number {
  const capped = RL_JITTER_CAPS_S[Math.min(index, RL_JITTER_CAPS_S.length - 1)] ?? RL_JITTER_CEILING_S;
  return Math.floor(secondsToMs(draw * capped));
}

/** A round that its next state no longer waits for is ended by the adapter. */
type AgentMove =
  | { readonly kind: "settled"; readonly settled: Settled
      /** When its wall or a ceiling ended it; absent when the round ended by itself. */
      readonly cutAtMs?: number }
  | {
      readonly kind: "store";
      readonly agent: AttemptCheckpoint;
      /** To send in the same act as the store, into the agent's own conversation. */
      readonly prompt?: string;
      /** When to wake it if its round has not ended by then, or it has had no seat. */
      readonly wakeAtMs: number;
    };

type AttemptCtx = {
  readonly nowMs: number;
  /** One random number in [0, 1); the wait it gives is stored before it begins. */
  readonly draw: number;
  readonly files: Pick<Files, "answer">;
  readonly launch: AgentLaunch;
  /** The host's own bound: how many rounds lost with their harness one agent may be asked again. */
  readonly restartLimit: number;
  /** Whether it has a seat now. It is asked nothing without one. */
  readonly seated: boolean;
};

/** `round` is what became of the last prompt; undefined for one sent none. Of a round that still runs only its ceilings are read. */
export function stepAttempt(was: AttemptCheckpoint, round: Round | undefined, ctx: AttemptCtx): AgentMove {
  const cp = fromSending(was, round?.sentAtMs);
  const { nowMs, launch, seated } = ctx;
  const wallMs = secondsToMs(launch.wallS);
  if (cp.waiting === "seat") {
    const { sinceMs, note, ...rest } = cp;
    if (seated) return stored({ ...rest, waiting: "round", attemptStartedMs: nowMs, deadlineMs: cp.deadlineMs + nowMs - sinceMs }, note ?? launch.prompt);
    if (nowMs < sinceMs + wallMs) return { kind: "store", agent: cp, wakeAtMs: sinceMs + wallMs };
    // The attempt that waited was never made.
    return finished({ ...cp, attempts: cp.attempts - 1 }, round?.turns ?? [], undefined, { kind: "no-seat", waitedS: launch.wallS });
  }
  // An agent that waits to be asked again has no round yet, whatever became of the one before it.
  if (round?.state === "ended" && cp.waiting !== "backoff") return ended(cp, round, ctx);

  // A bounded re-drive's wait has no wall to hit yet: its wall is armed from the wait's end (`boundedRedrive`).
  const owesFullWall = cp.waiting === "backoff" && cp.deadlineMs === cp.retryUntilMs + wallMs;
  // Any other wall is read before the backoff is honoured: a wait that outlives its wall is ended by it.
  if (!owesFullWall && nowMs >= cp.deadlineMs) return walled(cp, round?.turns ?? [], ctx);
  if (cp.waiting === "backoff") {
    if (nowMs < cp.retryUntilMs) return stored(cp);
    const prompt = cp.note ?? launch.prompt;
    return ask({ ...asking(cp), deadlineMs: owesFullWall ? nowMs + wallMs : cp.deadlineMs }, prompt, ctx);
  }
  if (round === undefined) return ask(cp, launch.prompt, ctx);
  const blown = ceilingBlown(round.turns, launch);
  return blown === undefined ? stored(cp) : { ...finished(cp, round.turns, undefined, blown), cutAtMs: nowMs };
}

/** What went by between the wake that asked for a prompt and its sending, on a busy machine or without a driver, is not the agent's. */
function fromSending(cp: AttemptCheckpoint, sentAtMs = 0): AttemptCheckpoint {
  const lateMs = sentAtMs - cp.attemptStartedMs;
  return cp.waiting !== "round" || lateMs <= 0 ? cp : { ...cp, attemptStartedMs: sentAtMs, deadlineMs: cp.deadlineMs + lateMs };
}

function stored(agent: AttemptCheckpoint, prompt?: string): AgentMove {
  return {
    kind: "store", agent, ...(prompt === undefined ? {} : { prompt }),
    // A wait may run past the wall it was taken under, and that wall ends it.
    wakeAtMs: agent.waiting === "backoff" ? Math.min(agent.retryUntilMs, agent.deadlineMs) : agent.deadlineMs,
  };
}

/** Every prompt of an agent goes through here; an agent at work has a seat already, so its correction never waits. */
function ask(cp: AttemptCheckpoint, prompt: string, { nowMs, seated, launch }: AttemptCtx): AgentMove {
  const agent = { ...cp, attemptStartedMs: nowMs };
  if (seated) return stored(agent, prompt);
  return {
    kind: "store", agent: { ...agent, waiting: "seat", sinceMs: nowMs, ...(prompt === launch.prompt ? {} : { note: prompt }) },
    wakeAtMs: nowMs + secondsToMs(launch.wallS),
  };
}

/** A seat wait begins again: nobody looked for one in between. */
export function takenUp(cp: AttemptCheckpoint, nowMs: number): AttemptCheckpoint {
  return cp.waiting === "seat" ? { ...cp, sinceMs: nowMs, deadlineMs: cp.deadlineMs + nowMs - cp.sinceMs } : cp;
}

/** The attempt with a round to wait for: the instant a backoff ran to is not stored past it. */
function asking(cp: AttemptCheckpoint): AttemptCheckpoint {
  if (cp.waiting !== "backoff") return cp;
  const { retryUntilMs: _due, note: _note, why: _why, ...rest } = cp;
  return { ...rest, waiting: "round" };
}

/** What an agent leaves that a person has ended: nothing of what it said, and what that had cost. */
export function killedAttempt({ attempts, resumed }: AttemptCheckpoint, turns: readonly Turn[]): Settled {
  return settleChild(metered({ death: { kind: "killed" }, attempts, ...(resumed === 0 ? {} : { resumed }) }, turns));
}

function ended(cp: AttemptCheckpoint, { turns, death }: Omit<RoundEnd, "endedAtMs">, ctx: AttemptCtx): AgentMove {
  const { launch } = ctx;
  const blown = ceilingBlown(turns, launch);
  if (blown !== undefined) return finished(cp, turns, undefined, blown);
  if (death === undefined) return answered(cp, turns, ctx);

  const retryable = TRANSIENT_CLASSES.has(deathClass(death));
  // A host restart earns a re-admit bounded on restartLimit, outside the re-drive rungs.
  if (death.kind === "interrupted" && ctx.nowMs < cp.deadlineMs && cp.resumed < ctx.restartLimit) {
    return ask({ ...cp, attempts: cp.attempts + 1, resumed: cp.resumed + 1 }, launch.prompt, ctx);
  }
  // The transient rung: a transient-class death the provider never billed, under the transientRetries cap.
  if (retryable && cp.transientRetries < launch.transientRetries && !reachedProvider(turns)) {
    const spent = cp.transientRetries + 1;
    const sleepMs = rateLimitedDeath(death) ? rateLimitedBackoffMs(spent - 1, ctx.draw) : backoffMs(spent - 1);
    return stored({
      ...cp, waiting: "backoff", retryUntilMs: ctx.nowMs + sleepMs,
      attempts: cp.attempts + 1, transientRetries: spent, ...whyOf(death),
    });
  }
  return boundedRedrive(cp, death, turns, ctx) ?? limitWait(cp, death, turns, ctx)
    ?? finished(cp, turns, harvest(turns, launch.workDir, deathSite(launch.schema, cp.attemptStartedMs), ctx.files), death, retryable && cp.transientRetries > 0);
}

/** What `status` says of a wait: the words that the step would have failed with. */
function whyOf(death: ChildDeath): { readonly why?: string } {
  const { error } = settleChild({ death });
  return error === undefined ? {} : { why: error };
}

/** An agent whose login is at its limit has asked nothing, so where it would fail it waits for the end of the limit instead, as often
 *  as its wall leaves room for. The rungs before this one are as for any other error: a step that they save is not made late. */
function limitWait(cp: AttemptCheckpoint, death: ChildDeath, turns: readonly Turn[], { nowMs, draw, launch }: AttemptCtx): AgentMove | undefined {
  if (death.kind !== "model-error" || death.cause !== "limit" || launch.transientRetries === 0 || reachedProvider(turns)) return undefined;
  const { untilMs = nowMs } = death;
  const retryUntilMs = untilMs > nowMs ? untilMs : nowMs + Math.floor(secondsToMs(LIMIT_WAIT_S * (0.8 + 0.4 * draw)));
  return retryUntilMs < cp.deadlineMs
    ? stored({ ...cp, waiting: "backoff", retryUntilMs, attempts: cp.attempts + 1, ...whyOf(death) }) : undefined;
}

function answered(cp: AttemptCheckpoint, turns: readonly Turn[], ctx: AttemptCtx): AgentMove {
  const { launch } = ctx;
  const harvested = harvest(turns, launch.workDir, cleanSite(launch.schema, cp.attemptStartedMs), ctx.files);
  if (saysItFailed(harvested.capture)) return finished(cp, turns, harvested, { kind: "declared" });
  if (harvested.answer === undefined) {
    const reason = harvested.refusal ?? NO_FENCE_ERROR;
    return cp.retried
      ? finished(cp, turns, undefined, { kind: "unparseable", error: reason })
      : correction(cp, noParseNote(reason), ctx);
  }
  const issues = replyIssues(launch.schema, harvested.answer);
  return issues.length === 0
    ? finished(cp, turns, harvested, undefined)
    : cp.retried
      ? finished(cp, turns, harvested, { kind: "rejected", issues })
      : correction(cp, schemaRefusalNote(issues), ctx);
}

function correction(cp: AttemptCheckpoint, note: string, ctx: AttemptCtx): AgentMove {
  return ask({ ...cp, retried: true, attempts: cp.attempts + 1 }, correctionPrompt(note), ctx);
}

/** Bounded (tool-progress) re-drive: bounded-class death, tool progress, under `launch.boundedRetries` (an absent `retry.bounded`
 * means one). */
function boundedRedrive(
  cp: AttemptCheckpoint,
  death: ChildDeath,
  turns: readonly Turn[],
  ctx: AttemptCtx,
): AgentMove | undefined {
  if (!BOUNDED_CLASSES.has(deathClass(death)) || !toolProgress(turns)
    || cp.boundedRetries >= ctx.launch.boundedRetries) {
    return undefined;
  }
  const spent = cp.boundedRetries + 1;
  const sleepMs = rateLimitedDeath(death)
    ? Math.floor(secondsToMs(ctx.draw * RL_BOUNDED_JITTER_CAP_S))
    : secondsToMs(BOUNDED_RETRY_BACKOFF_S);
  const retryUntilMs = ctx.nowMs + sleepMs;
  return stored({
    ...cp,
    waiting: "backoff",
    retryUntilMs,
    // Until the prompt is sent the wall stands one wall past the wait's end: `stepAttempt` reads that distance to tell this wait
    // from a transient one.
    deadlineMs: retryUntilMs + secondsToMs(ctx.launch.wallS),
    attempts: cp.attempts + 1,
    boundedRetries: spent,
    ...whyOf(death),
    // After a turn limit the re-drive says how much is left and reuses the session (a tool call means an assistant turn exists).
    ...(death.kind === "turn-limit" ? { note: turnLimitPrompt(death.turns, ctx.launch.schema) } : {}),
  });
}

/** The wall fell: what the child had said by now is what it leaves. A blown ceiling outranks the wall; a wall that harvested an
 * answer is `partial` and terminal. */
function walled(cp: AttemptCheckpoint, turns: readonly Turn[], ctx: AttemptCtx): AgentMove {
  const { launch } = ctx;
  const blown = ceilingBlown(turns, launch);
  if (blown !== undefined) return { ...finished(cp, turns, undefined, blown), cutAtMs: cp.deadlineMs };
  const death: ChildDeath = { kind: "wall", declaredS: launch.wallS };
  const harvested = harvest(turns, launch.workDir, deathSite(launch.schema, cp.attemptStartedMs), ctx.files);
  const redrive = harvested.answer === undefined ? boundedRedrive(asking(cp), death, turns, ctx) : undefined;
  return redrive ?? { ...finished(cp, turns, harvested, death), cutAtMs: cp.deadlineMs };
}

function finished(
  cp: AttemptCheckpoint,
  turns: readonly Turn[],
  harvested: Harvested | undefined,
  death: ChildDeath | undefined,
  retrySpent = false,
): Extract<AgentMove, { readonly kind: "settled" }> {
  const outcome: ChildOutcome = {
    ...(harvested?.answer === undefined ? {} : { answer: harvested.answer }),
    ...(death === undefined ? {} : { death }),
    ...(harvested === undefined ? {} : {
      capture: harvested.capture,
      ...(harvested.harvestSource === undefined ? {} : { harvestSource: harvested.harvestSource }),
      ...(harvested.answerFile === undefined ? {} : { answerFile: harvested.answerFile }),
      ...(harvested.declinedFenceIssues === undefined ? {} : { declinedFenceIssues: harvested.declinedFenceIssues }),
    }),
    ...(retrySpent ? { retrySpent: true } : {}),
    ...(cp.resumed === 0 ? {} : { resumed: cp.resumed }),
    attempts: cp.attempts,
  };
  return { kind: "settled", settled: settleChild(metered(outcome, turns)) };
}
