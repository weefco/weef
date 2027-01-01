// Text for the agents of a step from whoever runs the run: the store keeps every text, and an agent gets it once in each conversation,
// or all of them in its first prompt when it starts over.
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import { staleRevision, view, type Prompt, type Run, type StepView } from "@weefco/weef-core";
import { harnessOf } from "./harnesses.ts";
import { inRun } from "./places.ts";
import { Refused } from "./refused.ts";
import { stepOf, workingIn } from "./rounds.ts";
import { dirOf } from "./runs.ts";
import { isDriven, openStore, type Store } from "./store.ts";

/** Whether a prompt carries the whole task, alone or behind the note of a re-drive. */
export const carriesTask = (text: string, task: string): boolean => text === task || text.endsWith(`\n\n${task}`);

/** A prompt as it goes out: with the texts for its agent before the paragraph that says how to answer, every text of its step for a new
 *  conversation and only what the session has not had otherwise. */
export function withTexts(prompt: Prompt, store: Store, isNew: boolean): Prompt {
  const { key, text, launch } = prompt;
  const texts = store.textsFor(stepOf(key), prompt, isNew);
  if (texts.length === 0) return prompt;
  const block = `\n\n## Late steering from the orchestrator\n${texts.map((one) => `- ${one}`).join("\n")}`;
  // The whole task ends with that paragraph. A prompt that only asks for a better answer has none.
  const at = carriesTask(text, launch.prompt) ? text.lastIndexOf("\n\n") : text.length;
  return { ...prompt, text: `${text.slice(0, at)}${block}${text.slice(at)}` };
}

type Steered = {
  readonly step: string;
  /** Whether every agent of the step that is at work has the text now. */
  readonly delivered: boolean;
  /** Why the others do not, by the key of their prompts. */
  readonly missed?: Readonly<Record<string, string>>;
  readonly says: string;
  readonly revision: number;
};

/** How long an agent may take to come up in its session. */
const START_MS = 10_000;
const LOOK = "100 millis";

const no = (why: string, revision?: number): Result.Result<never, Refused> => Result.fail(new Refused(why, 3, undefined, revision === undefined ? {} : { revision }));

/** The step as somebody may still write to it, or why not. `revision`, when given, is judged in the store's transaction, so a text for a plan that changed in between is refused and stores nothing. */
function open(run: Run | undefined, id: string, revision: number | undefined): Result.Result<{ readonly step: StepView; readonly isHeld: boolean; readonly revision: number }, Refused> {
  if (run === undefined) return no("there is no run");
  const at = run.revision ?? 0;
  if (revision !== undefined && revision !== at) {
    const refused = staleRevision(at, revision);
    return Result.fail(new Refused(refused.why, 3, "stale_revision", { revision: at }));
  }
  const now = view(run);
  if (now.state === "over") return no(`the run is over (${now.verdict}), and none of its steps starts again: amend it`, at);
  const step = now.steps.find((one) => one.id === id);
  if (step === undefined) return no(`the graph has no step '${id}'`, at);
  if (step.type !== "agent") return no(`'${id}' is ${step.type.startsWith("e") ? "an" : "a"} ${step.type}, and only an agent takes text${step.type === "gate" ? ": answer it" : ""}`, at);
  return step.state === "pending" || step.state === "running" ? Result.succeed({ step, isHeld: now.state === "held", revision: at }) : no(`step '${id}' is over (${step.state}) and does not start again: amend it`, at);
}

/** Gives a text to the agents of a step: to those at work now, and to those that start later. */
export const steerStep = (run: string, id: string, text: string, revision?: number): Effect.Effect<Steered, Refused> => Effect.scoped(Effect.gen(function* () {
  if (process.env["WEEF_RUN"]) return yield* Effect.fail(new Refused("an agent of a run may not write to agents: to them a text comes from the owner of the run", 2, "steer_by_agent"));
  if (text.trim() === "") return yield* Effect.fail(new Refused("there is no text to give"));
  const dir = yield* dirOf(run);
  const store = yield* openStore(dir);
  const { harness, home } = store.about;
  const { adapter } = yield* harnessOf(harness);
  const { text: kept, judged: { step, isHeld, revision: at } } = yield* Effect.fromResult(store.keepText(id, text, (now) => open(now, id, revision)));

  /** Why the agent at work under this key does not have the text. Nothing when it has. */
  const reach = (key: string): Effect.Effect<string | undefined> => Effect.gen(function* () {
    const { talk } = adapter;
    if (talk === undefined) return `${harness} takes no text while an agent is at work`;
    const end = Date.now() + START_MS;
    const session = yield* Effect.sync(() => store.isHad(kept, key) ? "had" as const : workingIn(inRun(dir).rounds, adapter, key)).pipe(
      Effect.repeat({ until: (at) => at !== undefined || !isDriven(dir) || Date.now() >= end, schedule: Schedule.spaced(LOOK) }));
    if (session === "had") return undefined;
    if (session === undefined) return "it is at work in no session now";
    return yield* Effect.tryPromise({ try: () => talk.steer({ ...session, ...(home === undefined ? {} : { home }) }, text), catch: (cause) => cause instanceof Error ? cause.message : String(cause) }).pipe(
      Effect.match({ onFailure: (why) => why, onSuccess: () => { store.markHad(kept, key); return undefined; } }));
  });
  const working = (step.items ?? [step]).flatMap(({ state, key }) => state === "running" && key !== undefined ? [key] : []);
  const tried = yield* Effect.forEach(working, (key) => Effect.map(reach(key), (why) => [key, why] as const), { concurrency: "unbounded" });
  const missed = tried.filter((one): one is readonly [string, string] => one[1] !== undefined);
  const delivered = working.length > 0 && missed.length === 0;
  const says = [
    ...(delivered ? [`${id} has it, and reads it after the tool call it is at`] : []),
    ...(missed.length > 0 ? ["kept for the next prompt of the agent, if it needs one"] : []),
    ...(step.state === "pending" || step.items?.some(({ state }) => state === "pending") === true ? ["an agent that starts later gets it with its first prompt"] : []),
    ...(isHeld ? ["the run goes on once its gate is answered"] : isDriven(dir) ? [] : ["nothing drives the run now: wait takes it up"]),
  ].join("; ");
  return { step: id, delivered, ...(missed.length === 0 ? {} : { missed: Object.fromEntries(missed) }), says, revision: at };
}));
