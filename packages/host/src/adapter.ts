// What an adapter is to the host: one harness, as plain data and pure functions. The host starts the programs, keeps what
// they print and finds them again after a crash; an adapter says how a command line of its harness is spelled and what its
// output means. It keeps nothing, starts nothing and reads no clock, so all of it is tested on recorded output. What only some
// harnesses have is optional, and stands apart: `talk` reaches a session that is there, `used` and `judge` look at what the
// harness itself keeps.
//
// A module of an adapter has it as its default export. `weef harnesses --add <module>` makes it known to the host. What weef makes of
// each answer, and how to test an adapter, is in docs/ADAPTERS.md.
import type { ChildDeath, Opening, PromptLaunch, Run, Turn, Unkept } from "@weefco/weef-core";

export type { ChildDeath, Turn } from "@weefco/weef-core";

export type Adapter = {
  /** What `--on` calls it, and what a run keeps: small letters, digits and `-`. */
  readonly name: string;
  /** What the door of core is told of this harness. It is asked for each graph, so that a look that takes long is made only
   *  for a graph that needs it. Left out, it has no profiles, no names for models and no programs of its own. */
  readonly door?: (graph: unknown, home: string | undefined) => Door;
  /** Why it cannot start an agent like this one, in a line that names what is asked for, or nothing. Every field of `Agent` but
   *  its title has to reach `start` or be refused here: `test/laws.ts` holds an adapter to it, field by field. */
  readonly refuse: (agent: Agent) => string | undefined;
  /** The program that `start` begins its command line with, and in a few words how to get it. A run is refused with them on a
   *  machine that has no such program on its PATH. Left out, nobody looks. */
  readonly program?: { readonly name: string; readonly install: string };
  /** The program that works on one prompt. It finds the prompt on its stdin, and is started in the work dir of its agent. */
  readonly start: (ask: Ask) => Program;
  /** What such a program has printed. It is asked again and again while the program runs, each time with all there is by then, and
   *  once it is over: the last line may be half a line, and a line it does not know is no error. */
  readonly hear: (printed: Printed) => Heard;
  /** Whether `hear` makes nothing of this line of stdout, for a program that prints much which nobody reads. The host then does not
   *  hold it, and `hear` never sees it. The line may be half a line. */
  readonly skips?: (line: string) => boolean;
  /** Whether its program ends by itself at `maxTurns`. For one that does not, the host counts the replies and ends it. */
  readonly keepsMaxTurns: boolean;
  /** How many seconds apart its agents have to start, when many at once are too much for it. The owner's `paceS` goes before it. */
  readonly paceS?: number;
  /** Where a program that one of its sessions starts finds the id of that session: the name of a variable, and the key in the
   *  `_meta` of an MCP call. Agents are started without the variable, so that none passes for the session around it. */
  readonly session?: { readonly env: string; readonly meta?: string };
  /** The variable that says which home of the harness a program uses, with its settings and its login. A run keeps the value it was
   *  started with, so a driver that somebody else starts later uses the same one. */
  readonly home?: string;
  /** What every program of a run finds of that run besides `WEEF_RUN_DIR` and `WEEF_RUN_ID`, be it an agent, a command or a check: the
   *  names that graphs written for this harness know. */
  readonly vars?: (run: { readonly id: string; readonly runDir: string; readonly home: string | undefined }) => Readonly<Record<string, string>>;
  /** For a harness whose sessions can be spoken to from outside. Without it a session hears its news with its next call of weef,
   *  and an agent gets a text with its next prompt. */
  readonly talk?: Talk;
  /** What a session has used so far by the harness's own books, for a prompt whose program was ended before it could say. */
  readonly used?: (to: Session) => Used | undefined;
  /** What speaks against starting these steps now that only the harness can know, a line for each: a model that it does not have,
   *  or a repository that is not clean. `graph` is as core stores it, and `starts` says which of its steps are to begin. */
  readonly judge?: (graph: Run["launch"]["graph"], now: Judging) => readonly Objection[];
  /** What an agent has to know of what this harness holds it to. It stands before its task, each time that is sent. `step` is its
   *  step as the graph has it. */
  readonly rules?: (agent: Agent, step: Readonly<Record<string, unknown>>) => readonly string[];
  /** For the keys that `Door.serves` names: why a step that says it is done has not kept its word. */
  readonly unkept?: (runDir: string) => Unkept;
};

export type Judging = {
  readonly home: string | undefined;
  readonly runDir: string;
  /** Whether a step is to begin now. */
  readonly starts: (step: string) => boolean;
  /** Nothing of the run is at work, so whatever is unfinished was left by others. */
  readonly isQuiet: boolean;
};
export type Objection = { readonly step: string; readonly why: string };

/** A session of the harness, with the home it is of (`Adapter.home`) and the profile, for an agent that has one. The owner of a run has the
 *  chat with it that it was of when it started the run (`Talk.chatOf`). */
export type Session = { readonly id: string; readonly home?: string; readonly profile?: string; readonly chat?: string };

/** A session whose agent weef has ended. What was started in it after `beforeMs`, by the clock of `Date.now`, is somebody else's. */
export type EndedSession = Session & { readonly beforeMs: number };

/** Both reject with `Unreached` when the session is not to be had now, and its message says why. */
export type Talk = {
  /** Gives a session a prompt that nobody typed. Two with one `id` are one prompt. A session in the middle of a turn gets nothing
   *  and is `busy`, unless the prompt may `queue` behind it. `message` is asked for at the last moment, and may find that there is
   *  nothing to say any more. */
  readonly prompt: (to: Session, message: () => { readonly text: string; readonly id: string } | undefined, queue: boolean) => Promise<"taken" | "busy">;
  /** Hands a text to the turn that a session is in, which reads it before it goes on. */
  readonly steer: (to: Session, text: string) => Promise<void>;
  /** Ends what each session left running outside its agent's program. One call has every session that is to be ended by then, those of
   *  other homes and profiles too, and the most urgent first. One answer for each: why it could not, and then the session comes again,
   *  or nothing. Without it, weef never asks. */
  readonly endLeft?: (sessions: readonly EndedSession[]) => Promise<readonly { readonly session: string; readonly why?: string }[]>;
  /** The chat that a session is of now, for a harness where a chat can go on in another session, and a session in another chat. Asked when
   *  the session starts a run: later nobody can tell whether the run is one of that chat. */
  readonly chatOf?: (of: Session) => string | undefined;
  /** How a session of this harness asks weef for something, as the text of a prompt says it. */
  readonly callOf: CallOf;
};

/** How the reader does something to a run: a call of a tool, or a command line. */
export type CallOf = (action: string, run: string, args: Readonly<Record<string, unknown>>) => string;

export class Unreached extends Error {}

export type Door = {
  /** The profiles a step may name. */
  readonly profiles?: readonly string[];
  /** The names a graph may give a model by. A table that WEEF_MODEL_TABLE names comes before it. */
  readonly models?: Opening["env"]["models"];
  /** Absolute folders the harness keeps its own programs in: a check may name one there. */
  readonly programs?: readonly string[];
  /** The keys of a step that this harness holds its agents to, by `unkept`. */
  readonly serves?: { readonly repo?: true; readonly bead_close?: true };
};

/** What a step asks of the harness that runs its agent. What a step says beside this is seen to by weef, and no adapter hears of
 *  it: the shape of the answer, the time limit, the ceilings on calls and tokens, and when to ask again. */
export type Agent = {
  /** What weef calls it. */
  readonly key: string;
  /** Without a model the harness picks one. Without a provider it takes the one it would use for that model. */
  readonly model?: string;
  readonly provider?: string;
  readonly profile?: string;
  /** What a person sees as the name of its session, on a harness that names them. */
  readonly title?: string;
  /** It may read and search, and every other tool is kept from it. */
  readonly readOnly?: true;
  /** It has no tools at all, and answers at once. */
  readonly singleCall?: true;
  readonly thinking?: NonNullable<PromptLaunch["thinkingLevel"]>;
  /** How many replies it may give to one prompt. */
  readonly maxTurns?: number;
};

export type Ask = {
  readonly agent: Agent;
  /** The session of the conversation that this prompt goes on with. Nothing for the first prompt of a key. */
  readonly session: string | undefined;
  /** The file that stdin is read from, for a harness that takes its prompt by a file. */
  readonly promptFile: string;
  /** What the owner of this machine adds to every command line of this harness (`args` in the config of weef). */
  readonly args: readonly string[];
};

export type Program = {
  readonly argv: readonly [string, ...string[]];
  /** Over the variables of the host. One that is undefined is taken away. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** A text that the host writes in front of the prompt on stdin, for a harness that takes the first word of a prompt for a
   *  command of its own. It has to end in a space or a line break, or the word that follows it is no word of the prompt. `prompt.json`
   *  and what core sees of the conversation keep the prompt as it was. */
  readonly before?: string;
};

export type Printed = { readonly stdout: string; readonly stderr: string };

/** Tokens. `input` is what was new to the provider: what is read from a cache does not count, what is written to it does. `all` is
 *  everything that was read or written, caches and output too. */
export type Used = { readonly input: number; readonly all: number };

export type Heard = {
  /** The id to go on with this conversation by, once the harness can go on with it and no sooner: every later prompt of the agent
   *  goes there, also after a crash. */
  readonly session?: string;
  /** What was said to this one prompt, oldest first, without the prompt. The parts of one reply are one turn. */
  readonly turns: readonly Turn[];
  /** What the whole session has used by now, from a harness that counts by session. The host takes off what it had used before
   *  this prompt and puts the rest on the last reply. A harness that counts by reply puts it into `turns` and leaves this out. */
  readonly total?: Used;
  /** What the harness itself said of the end. Nothing while it runs, and nothing when its program died before it could: the host
   *  then judges by the exit code, and 0 is complete. A request that the provider refused is a `model-error`, whose `cause` is the
   *  HTTP status, `quota` when the account is at a limit, or `login` when the harness is not logged in, neither of which asking
   *  again gets past. `limit` is for a harness that says itself that it asks nothing until a limit is over, with the end of it in
   *  `untilMs` when it names one: the step waits for that. Words in `detail` can go before a status. */
  readonly end?: "complete" | ChildDeath;
  /** What of its stderr says why it died, for a harness that writes other things there too. Left out, all of it does. */
  readonly complaint?: string;
};

/** The end of a round whose harness has no login, or one that its provider does not take. `how` is what the reader has to do.
 *  The harness's own first line stands behind it, because the cause may be a wrong key in the environment. */
export function notLoggedIn(how: string, said: string): ChildDeath {
  const line = said.split("\n").map((one) => one.trim()).find((one) => one !== "");
  return { kind: "model-error", detail: `not logged in: ${how}${line === undefined ? "" : ` (${line})`}`, cause: "login" };
}

/** So that a program bun starts reads no `.env`, no `bunfig.toml` and installs no package from the folder it is
 *  started in. The host passes these to every program it launches by bun, and an adapter that launches its own
 *  program through bun passes them too. */
export const NO_FOLDER_FILES: readonly string[] = ["--no-env-file", "--config=/dev/null", "--no-install"];

/** Each whole JSON object of a stream with one on every line. Half a line and foreign lines are left out. */
export function linesOf(stdout: string): readonly Readonly<Record<string, unknown>>[] {
  return stdout.split("\n").flatMap((line) => {
    if (!line.startsWith("{")) return [];
    try {
      return [JSON.parse(line) as Readonly<Record<string, unknown>>];
    } catch {
      return [];
    }
  });
}
