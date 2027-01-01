// The agents of one run: a prompt is one process of the harness in a folder of its own, a group that writes files and outlives the driver.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import type { ChildDeath, Prompt, PromptLaunch, RoundEnd, Running, Turn } from "@weefco/weef-core";
import type { Adapter, Agent, Heard, Session, Used } from "./adapter.ts";
import { makeDir } from "./places.ts";
import { printedSoFar } from "./printed.ts";
import { isAt, killTree, look } from "./processes.ts";

/** Links its pid to one name before it starts anything, so a prompt that two drivers sent runs once. */
const SHELL = `dir=$1; shift
echo $$ > "$dir/pid.$$"; ln "$dir/pid.$$" "$dir/pid" 2>/dev/null || exit 0
"$@" > "$dir/stdout" 2> "$dir/stderr" < "$dir/prompt.txt"
echo $? > "$dir/exit.tmp"; mv "$dir/exit.tmp" "$dir/exit"`;
const SHELL_NAME = "weef";

/** A prompt that was sent, with its place in the order they were sent in. */
export type Sent = Prompt & {
  readonly nth: number;
  /** What its session had used by then, when the harness keeps books of its own. */
  readonly used?: Used;
};

/** The model of a run that leaves the choice to its harness; a step naming a model and no provider keeps this provider. */
export const HARNESS_PICKS = { provider: "harness", modelId: "default" } as const;

/** What an adapter is told of an agent. */
export function agentOf(key: string, { model: { provider, modelId }, profile, title, readOnly, singleCall, thinkingLevel, turnCap }: PromptLaunch): Agent {
  return {
    key, ...(modelId === HARNESS_PICKS.modelId ? {} : { model: modelId }), ...(provider === HARNESS_PICKS.provider ? {} : { provider }),
    ...(profile === undefined ? {} : { profile }), ...(title === undefined ? {} : { title }), ...(readOnly === undefined ? {} : { readOnly }), ...(singleCall === undefined ? {} : { singleCall }),
    // A ceiling on calls is core's to keep, which ends the round itself.
    ...(thinkingLevel === undefined ? {} : { thinking: thinkingLevel }), ...(turnCap?.bound === "turns" ? { maxTurns: turnCap.value } : {}),
  };
}

const POLL = "50 millis";
/** How often the replies of an agent are counted whose harness knows no turn limit. */
const COUNT = "500 millis";
/** How long a round that was sent may take to say which process it is. */
const STARTS_MS = 10_000;
/** The shell's codes for a program that a signal ended are above this. */
const SIGNALLED = 128;

type Rounds = {
  readonly send: (prompt: Prompt) => Running;
  /** Every round a process was started for, by prompt id. */
  readonly rejoin: () => Record<string, Running>;
  /** Whether the next prompt of a key goes on in a session: an earlier round of it had a reply in one. */
  readonly resumes: (key: string) => boolean;
  /** Whether a prompt begins a new conversation: none of the earlier prompts of its key had a reply in a session. */
  readonly isNew: (prompt: Prompt) => boolean;
  readonly dirOf: (promptId: string) => string;
  /** Whether `ended` of a round has been resolved: one that has not is at work for whoever follows it, whatever its process does now. */
  readonly hasEnded: (promptId: string) => boolean;
};

const pidIn = (dir: string): number | undefined => existsSync(join(dir, "pid")) ? Number(readFileSync(join(dir, "pid"), "utf8")) || undefined : undefined;

/** Whether a process has the round, or none ever will. */
const isTaken = (dir: string): boolean => existsSync(join(dir, "pid"));

/** Takes a round that no process has claimed in time, so a shell that comes later finds it taken. */
function giveUp(dir: string): void {
  try {
    writeFileSync(join(dir, "pid"), "none", { flag: "wx" });
  } catch (cause) {
    // It has come in the last moment, and is followed as any other. Or somebody has removed the run, whose driver ends it all.
    if (!["EEXIST", "ENOENT"].includes((cause as NodeJS.ErrnoException).code ?? "")) throw cause;
  }
}

/** Whether the process of the round in `dir` lives; one sent a moment ago may have yet to say which it is. */
export function roundLives(dir: string): boolean {
  const pid = pidIn(dir);
  if (pid !== undefined) return isAt(pid, dir);
  return !isTaken(dir) && Date.now() - (statSync(join(dir, "prompt.json"), { throwIfNoEntry: false })?.mtimeMs ?? -Infinity) < STARTS_MS;
}

/** Ends every round whose folder is in `root`, also when that is gone: the arguments of its process still name it. */
export function endAll(root: string): void {
  for (const pid of look().allIn(root)) killTree(pid);
}

/** The step of an agent, by the key of its prompts or the id of one. */
export const stepOf = (key: string): string => key.slice(0, key.lastIndexOf("#"));
export const roundIn = (root: string, id: string): string => join(root, encodeURIComponent(id));

/** Every prompt that was sent, the first one first. One in `known`, by the name of its folder, is not read again. */
export const sentIn = (root: string, known = new Map<string, Sent>()): readonly Sent[] => readdirSync(root).flatMap((name) => {
  const path = join(root, name, "prompt.json");
  const one = known.get(name) ?? (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as Sent : undefined);
  if (one === undefined) return [];
  known.set(name, one);
  return [one];
}).sort((one, other) => one.nth - other.nth);

export const textIn = (root: string, id: string, name: string): string | undefined => {
  const path = join(roundIn(root, id), name);
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
};
/** When the first of these files of a round was last written, of those that are there. */
export const timeOf = (dir: string, ...names: readonly string[]): number | undefined => names.map((name) => statSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs).find((at) => at !== undefined);
/** What the adapter hears of the round of a prompt, for one that asks more than once. */
export function hears(root: string, adapter: Adapter): (id: string) => Heard {
  const printed = printedSoFar(adapter.skips);
  return (id) => adapter.hear({ stdout: printed(join(roundIn(root, id), "stdout")), stderr: textIn(root, id, "stderr") ?? "" });
}

/** The session in which an agent is at work now, by the key of its prompts. */
export function workingIn(root: string, adapter: Adapter, key: string): Session | undefined {
  const mine = existsSync(root) ? sentIn(root).filter((one) => one.key === key) : [];
  const last = mine.at(-1);
  if (last === undefined || !roundLives(roundIn(root, last.id)) || textIn(root, last.id, "exit") !== undefined) return undefined;
  const heard = hears(root, adapter);
  const id = mine.map((one) => heard(one.id).session).findLast((session) => session !== undefined);
  const { profile } = last.launch;
  return id === undefined ? undefined : { id, ...(profile === undefined ? {} : { profile }) };
}

/** `args` go to every program of this harness, `home` is the one that they use, `envOf` is what one has in its environment, and `ending`
 *  hears of a round before its program is ended. */
export function roundsIn(root: string, adapter: Adapter, args: readonly string[], envOf: (prompt: Prompt) => NodeJS.ProcessEnv, home?: string, ending?: (id: string) => void): Rounds {
  makeDir(root);
  const text = (id: string, name: string): string | undefined => textIn(root, id, name);
  const heard = hears(root, adapter);
  /** Only the driver writes a prompt, and `send` puts it in here anew. */
  const known = new Map<string, Sent>();
  const sent = (): readonly Sent[] => sentIn(root, known);
  const usedNow = (session: string | undefined, { launch: { profile } }: Prompt): Used | undefined =>
    session === undefined ? undefined : adapter.used?.({ id: session, ...(home === undefined ? {} : { home }), ...(profile === undefined ? {} : { profile }) });

  /** The conversation up to and with this prompt; each prompt is a `user` turn, where core sees an attempt begin. */
  const conversation = (id: string): readonly Turn[] => {
    const all = sent();
    const mine = all.find((one) => one.id === id);
    let before: Used = { input: 0, all: 0 };
    const talk = all.filter((one) => one.key === mine?.key);
    return talk.filter((one) => one.nth <= (mine?.nth ?? 0)).flatMap((one, at) => {
      const { turns, session, total: said } = heard(one.id);
      // One that was ended before it could say what it used: the next prompt has noted it, and with none its session still says so.
      const next = talk[at + 1];
      const total = said ?? (next === undefined ? usedNow(session, one) : next.used);
      const billed = total === undefined ? turns : withBill(turns, before, total);
      before = total ?? before;
      return [{ role: "user" as const, parts: [{ kind: "text" as const, text: one.text }], answered: true, inputTokens: 0 }, ...billed];
    });
  };

  // A round that wrote its exit is over without a question to the system.
  const isOver = (id: string): boolean => {
    const dir = roundIn(root, id);
    if (isTaken(dir) && existsSync(join(dir, "exit"))) return true;
    if (!isTaken(dir) && !roundLives(dir)) giveUp(dir);
    return isTaken(dir) && !roundLives(dir);
  };

  /** How a round that is over died, or nothing when its harness is through with it. */
  const deathOf = ({ id, key, launch }: Prompt): ChildDeath | undefined => {
    const { end, turns, complaint = text(id, "stderr") ?? "" } = heard(id);
    // A harness may not say which limit it was that it ended at.
    if (end !== undefined && end !== "complete" && end.kind === "turn-limit") return { ...end, turns: agentOf(key, launch).maxTurns ?? end.turns };
    // An agent that was through before it could be ended at its limit is through.
    if (end !== undefined) return end === "complete" ? undefined : end;
    const capped = text(id, "capped");
    if (capped !== undefined) return { kind: "turn-limit", turns: Number(capped) };
    const code = text(id, "exit");
    if (code === undefined) return { kind: "interrupted", detail: `the ${adapter.name} process is gone` };
    if (Number(code) === 0) return undefined;
    if (Number(code) > SIGNALLED) return { kind: "interrupted", detail: `${adapter.name} ended with code ${code.trim()}` };
    const said = turns.flatMap(({ parts }) => parts.flatMap((part) => part.kind === "text" ? [part.text] : []));
    return { kind: "exit", code: Number(code), capture: [...said, complaint].join("\n") };
  };

  const end = (id: string): Effect.Effect<void> => Effect.gen(function* () {
    const dir = roundIn(root, id);
    yield* Effect.sync(() => isOver(id) || pidIn(dir) !== undefined).pipe(Effect.repeat({ until: (is) => is, schedule: Schedule.spaced(POLL) }));
    const pid = pidIn(dir);
    if (pid === undefined || !roundLives(dir)) return;
    ending?.(id);
    killTree(pid);
  });

  /** Ends a round that goes on past its turn limit. Its folder keeps that, for a driver that comes later. */
  const capped = ({ id, key, launch }: Prompt): Effect.Effect<never> => {
    const { maxTurns } = agentOf(key, launch);
    if (adapter.keepsMaxTurns || maxTurns === undefined) return Effect.never;
    const replies = Effect.sync(() => heard(id).turns.filter(({ role, answered }) => role === "assistant" && answered).length);
    return replies.pipe(
      Effect.repeat({ until: (count) => count > maxTurns, schedule: Schedule.spaced(COUNT) }),
      Effect.andThen(Effect.sync(() => { if (!isOver(id)) writeFileSync(join(roundIn(root, id), "capped"), String(maxTurns)); })),
      Effect.andThen(end(id)),
      Effect.andThen(Effect.never),
    );
  };

  const heardOf = new Set<string>();
  const over = (prompt: Prompt): Effect.Effect<RoundEnd> => {
    const { id } = prompt;
    return Effect.sync(() => isOver(id)).pipe(
      Effect.repeat({ until: (is) => is, schedule: Schedule.spaced(POLL) }),
      Effect.raceFirst(capped(prompt)),
      Effect.andThen(Effect.sync(() => {
        heardOf.add(id);
        const death = deathOf(prompt);
        // A program that was killed left no `exit`, and the last it wrote is the nearest there is to its end.
        const last = timeOf(roundIn(root, id), "exit", "stdout", "pid");
        return { turns: conversation(id), endedAtMs: Math.floor(last ?? Date.now()), ...(death === undefined ? {} : { death }) };
      })),
    );
  };

  const follow = (prompt: Prompt): Running => {
    const ended = Effect.runPromise(over(prompt));
    const sentAtMs = timeOf(roundIn(root, prompt.id), "prompt.json");
    return { sentAtMs, ended, said: () => conversation(prompt.id), end: async () => { await Effect.runPromise(end(prompt.id)); await ended; } };
  };

  /** The session of a round that had a reply: harnesses name one at once and keep it from the first reply on, so one without a reply is
   *  refused each time that it is taken up. */
  const sessionOf = (id: string): string | undefined => {
    const { session, turns } = heard(id);
    return session !== undefined && turns.some(({ role }) => role === "assistant") ? session : undefined;
  };
  const resumes = (key: string): boolean => sent().some((one) => one.key === key && sessionOf(one.id) !== undefined);
  /** The session that a prompt goes on in: the last one of an earlier prompt of its key, none if it begins a new conversation. */
  const sessionFor = (prompt: Prompt): string | undefined => sent()
    .filter((one) => one.key === prompt.key && one.id !== prompt.id).map(({ id }) => sessionOf(id))
    .findLast((session) => session !== undefined);

  return {
    dirOf: (id) => roundIn(root, id),
    hasEnded: (id) => heardOf.has(id),
    resumes,
    isNew: (prompt) => sessionFor(prompt) === undefined,
    send: (prompt) => {
      const dir = roundIn(root, prompt.id);
      const earlier = sent();
      const session = sessionFor(prompt);
      makeDir(dir);
      const promptFile = join(dir, "prompt.txt");
      const nth = earlier.find(({ id }) => id === prompt.id)?.nth ?? (earlier.at(-1)?.nth ?? 0) + 1;
      const used = usedNow(session, prompt);
      const { argv, env, before } = adapter.start({ agent: agentOf(prompt.key, prompt.launch), session, promptFile, args });
      // The text in front of the prompt is the program's alone: `prompt.json` and the conversation hold the prompt as it was.
      writeFileSync(promptFile, `${before ?? ""}${prompt.text}`);
      const environment = { ...envOf(prompt), ...env };
      // Whoever finds `prompt.json` finds the whole round, and its time is when the prompt went out: nothing but the start comes after it.
      const now: Sent = { ...prompt, nth, ...(used === undefined ? {} : { used }) };
      writeFileSync(join(dir, "prompt.tmp"), JSON.stringify(now));
      renameSync(join(dir, "prompt.tmp"), join(dir, "prompt.json"));
      known.set(basename(dir), now);
      const child = spawn("/bin/sh", ["-c", SHELL, SHELL_NAME, dir, ...argv], { cwd: prompt.launch.workDir, env: environment, detached: true, stdio: "ignore" });
      child.unref();
      return follow(prompt);
    },
    rejoin: () => Object.fromEntries(sent().filter(({ id }) => isTaken(roundIn(root, id))).map((prompt) => [prompt.id, follow(prompt)])),
  };
}

/** The turns of one prompt with what it used on the last reply, from what its session had used before it and by its end. */
function withBill(turns: readonly Turn[], before: Used, total: Used): readonly Turn[] {
  const last = turns.findLastIndex(({ role }) => role === "assistant");
  return turns.map((turn, at) => at !== last ? turn : { ...turn, inputTokens: Math.max(0, total.input - before.input), tokens: Math.max(0, total.all - before.all) });
}
