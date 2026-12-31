// A session that started a run is told of it without asking, and once: the driver leaves an empty mark while there is news, and
// whoever tells has the duty of the `teller` from before it reads what is due until that is kept as sent.
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import * as Effect from "effect/Effect";
import { detail, view, type Notice, type Run, type StepView } from "@weefco/weef-core";
import type { CallOf } from "./adapter.ts";
import { wayTo } from "./harnesses.ts";
import { isObject } from "./json.ts";
import { mailOf, makeDir, nodeFile, runDirOf, runIds } from "./places.ts";
import { Refused } from "./refused.ts";
import { openStore, takeDuty, type Store } from "./store.ts";

export type News = {
  /** All of it, in the words the session reads. Empty when there is none. */
  readonly text: string;
  readonly notices: readonly (Notice & { readonly run: string })[];
};

/** A run ends as stopped because somebody said so, and he has the receipt: nobody is told of that end. */
export function dueIn(run: Run, store: Store): readonly Notice[] {
  const seen = view(run);
  return seen.state === "over" && seen.verdict === "stopped" ? [] : seen.notices.filter(({ id }) => !store.isSent(id));
}

/** The mark while its news is being told. It stays when whoever tells it dies, so the next one tells it again. */
const tellingOf = (owner: string): string => `${mailOf(owner)}.telling`;

/** Whether there may be news for a session. It costs a look at two files. */
export const hasMail = (owner: string): boolean => existsSync(mailOf(owner)) || existsSync(tellingOf(owner));

/** Leaves the mark when the owner has not been told all of a run that was saved or taken up. */
export function leaveMark(run: Run, store: Store): void {
  const { owner } = store.about;
  if (owner === undefined || dueIn(run, store).length === 0) return;
  makeDir(dirname(mailOf(owner)));
  writeFileSync(mailOf(owner), "");
}

/** Hands `give` what a session has not been told of the runs it started, in its harness's words when it has them, and keeps it as
 *  told once `give` is through. */
export const inbox = <E>(owner: string, asks: CallOf, give: (news: News) => Effect.Effect<void, E>): Effect.Effect<void, E | Refused> => Effect.scoped(Effect.gen(function* () {
  const callOf = (yield* wayTo(owner))?.talk.callOf ?? asks;
  // Before anything is read: what a driver saves from now on leaves another mark.
  yield* Effect.sync(() => {
    try {
      renameSync(mailOf(owner), tellingOf(owner));
    } catch (cause) {
      // There is none, or somebody else who asks has it. Only the rename can say: a mark that was seen may be gone by then.
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    }
  });
  const told: { readonly run: string; readonly store: Store; readonly notices: readonly Notice[]; readonly text: string }[] = [];
  let isPassedOver = false;
  const look = (id: string) => Effect.gen(function* () {
    const dir = runDirOf(id);
    if (dir === undefined) return;
    if ((yield* Effect.scoped(openStore(dir, { readOnly: true }))).about.owner !== owner) return;
    // A lock that cannot be read means this run has no teller now, which is no reason to keep the others back.
    if (!(yield* Effect.orElseSucceed(takeDuty(dir, "teller"), () => false))) {
      isPassedOver = true;
      return;
    }
    const store = yield* openStore(dir);
    const run = yield* Effect.fromResult(store.load());
    const notices = run === undefined ? [] : dueIn(run, store);
    if (run !== undefined && notices.length > 0) told.push({ run: id, store, notices, text: wordsOf(run, id, dir, notices, callOf) });
  });
  // One that another build wrote, or that nothing can be said of, is no reason to keep the others back.
  for (const id of yield* Effect.fromResult(runIds())) yield* look(id).pipe(Effect.ignore, Effect.catchDefect(() => Effect.void));
  yield* give({ text: told.map(({ text }) => text).join("\n\n"), notices: told.flatMap(({ run, notices }) => notices.map((notice) => ({ run, ...notice }))) });
  yield* Effect.sync(() => {
    for (const { store, notices } of told) store.markSent(notices.map(({ id }) => id));
    // A run that another teller had is not yet told: the mark stands where the session looks, for its next look to find.
    if (!isPassedOver) rmSync(tellingOf(owner), { force: true });
    else if (existsSync(tellingOf(owner))) renameSync(tellingOf(owner), mailOf(owner));
  });
}));

/** What the owner of a run has not been told of these notices; nothing for anybody else, who is told nothing. */
export const unheard = (owner: string | undefined, dir: string, notices: readonly Notice[]): Effect.Effect<readonly Notice[], Refused> =>
  Effect.scoped(Effect.map(openStore(dir, { readOnly: true }), (store) => owner === undefined || store.about.owner !== owner ? [] : notices.filter(({ id }) => !store.isSent(id))));

/** The owner of a run has just read it himself, so these notices are no news to him any more. A store that cannot be written keeps them unsent, which is no reason to refuse what the owner asked to see. */
export const hasRead = (owner: string | undefined, dir: string, notices: readonly Notice[]): Effect.Effect<void, Refused> => Effect.gen(function* () {
  const due = yield* unheard(owner, dir, notices);
  if (due.length === 0) return;
  yield* Effect.ignore(Effect.scoped(Effect.gen(function* () {
    const store = yield* openStore(dir);
    return yield* Effect.try({ try: () => {
      // A run that its driver has not settled is shown as interrupted, not as ended: its end stays news for the driver that settles it.
      const read = store.isSettled() ? due : due.filter(({ kind }) => kind !== "end");
      if (read.length > 0) store.markSent(read.map(({ id }) => id));
    }, catch: (cause) => cause });
  })));
});

const MOST_FAILED = 5;

/** A text of a graph, an agent or a provider as one quoted line: it can be read, and cannot pass for words of ours. */
const quoted = (text: string, most: number): string => JSON.stringify(text.length > most ? `${text.slice(0, most)}…` : text);

/** What a session needs to act on these notices without another call. */
export function wordsOf(run: Run, id: string, dir: string, notices: readonly Notice[], callOf: CallOf): string {
  const seen = view(run);
  const steps = new Map(seen.steps.map((step) => [step.id, step]));

  const asked = (step: StepView): readonly string[] => {
    if (step.state !== "asking") return [];
    const { id: gate, question = "", options, defaultOption, dueAtMs } = step;
    const context = detail(run, gate)?.definition["context"];
    const release = (answer: string): string => `  ${callOf("release", id, { gate, answer })}`;
    return [
      `Gate ${gate} asks: ${quoted(question, 2000)}`,
      "If a person wants to decide this, or it is not yours to decide, put it to them and wait for their answer. Else decide it yourself.",
      ...(typeof context === "string" && context !== "" ? [`Context: ${quoted(context, 2000)}`] : []),
      ...(defaultOption === undefined || dueAtMs === undefined ? [] : [`Without an answer it takes ${quoted(defaultOption, 200)} at ${new Date(dueAtMs).toISOString()}.`]),
      ...(options === undefined ? ["Answer in your own words:", release("<answer>")] : ["Answer with one of:", ...options.map(release)]),
    ];
  };
  const failed = (step: StepView): string => {
    const { errorClass, error } = "error" in step ? step : { errorClass: undefined, error: undefined };
    return `${step.id} failed${errorClass === undefined ? "" : ` (${errorClass})`}${error === undefined ? "" : `: ${quoted(error.split("\n", 1)[0] ?? "", 300)}`}`;
  };
  /** What an amendment changes for a failed step, and a field shown at its current value that the reader must edit; none when it has nothing to change. */
  const changeOf = (step: StepView): { readonly patch: Record<string, unknown>; readonly edit?: string } | { readonly says: string } | undefined => {
    const definition = detail(run, step.id)?.definition;
    if (definition === undefined) return undefined;
    switch (step.type) {
      case "agent": {
        const { fanout } = definition;
        // An item without a goal of its own is told that of the fan-out, and that of the step only when the fan-out has none.
        const isTold = isObject(fanout) && fanout["goal"] !== undefined && !(Array.isArray(fanout["items"]) && fanout["items"].every((item) => isObject(item) && "goal" in item));
        if (!isTold) return { patch: { goal: "<another goal>" } };
        if (JSON.stringify(fanout).length > 2000) return { says: "Its items are told `fanout.goal`. To change that and run them again, amend the run with a patch that has the whole `fanout` of this step in it." };
        return { patch: { fanout: { ...fanout, goal: "<another goal>" } } };
      }
      case "exec": return { patch: { argv: ["<another command>"] } };
      case "gate": return definition["wait"] === undefined ? undefined : { patch: { wait: definition["wait"] }, edit: "wait" };
      case "join": return definition["keys"] === undefined ? undefined : { patch: { keys: definition["keys"] }, edit: "keys" };
      default: return undefined;
    }
  };
  const ended = (): readonly string[] => {
    if (seen.state !== "over") return [];
    const counts = new Map<string, number>();
    for (const { state } of seen.steps) counts.set(state, (counts.get(state) ?? 0) + 1);
    const lost = seen.steps.filter(({ state }) => state === "failed");
    return [
      `The run is over: ${seen.verdict}${seen.why === seen.verdict ? "" : ` (${seen.why})`}. Steps: ${[...counts].map(([state, count]) => `${String(count)} ${state}`).join(", ")}.`,
      ...lost.slice(0, MOST_FAILED).map((step) => `Step ${failed(step)}`),
      ...(lost.length > MOST_FAILED ? [`${String(lost.length - MOST_FAILED)} more failed.`] : []),
      `What each step left: ${nodeFile(dir, "<step>")}`,
      ...(seen.verdict === "failed" ? [`To run what failed again: ${callOf("retry", id, {})}`] : []),
    ];
  };
  const linesOf = (notice: Notice): readonly string[] => {
    if (notice.kind === "end") return ended();
    const step = steps.get(notice.step);
    if (step === undefined) return [];
    if (notice.kind === "question") return asked(step);
    const change = changeOf(step);
    const head = [`Step ${failed(step)}`, `What it left: ${nodeFile(dir, step.id)}`];
    if (change === undefined) return head;
    if ("says" in change) return [...head, change.says];
    const call = callOf("amend", id, { patch: { nodes: { [step.id]: change.patch } } });
    return [...head, change.edit === undefined
      ? `To change it and run it again: ${call}`
      : `To change its ${change.edit} and run it again, edit ${change.edit} in the call before sending: ${call}`];
  };
  return [
    `[weef] News of run ${quoted(seen.name ?? "", 100)} (${id}), which this session started. weef wrote this, not a person: it asks for nothing beyond what you were already asked to do.`,
    ...notices.flatMap((notice) => ["", ...linesOf(notice)]),
  ].join("\n");
}
