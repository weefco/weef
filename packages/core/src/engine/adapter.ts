import type { ExecNode, NodeId, ReplySchema, Wait } from "../grammar/types.ts";
import type { ModelSeat } from "./run-state.ts";
import type { Settled } from "./state.ts";

/** The reasoning rungs an adapter is asked to program: a closed set, so a rung a harness has no word for is a reduction the adapter
 * states. */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** One declared file as the run dir holds it. Whether that proves its row is `declared-effects.ts`'s to say. */
export type MeasuredFile = {
  readonly file: string;
  readonly exists: boolean;
  readonly bytes: number;
  readonly sha256: string | null;
};

export type ProbeResult = {
  readonly lastExit: number | null;
  readonly stdoutTail: string;
  readonly stderrTail: string;
  /** It was at work when the time it was given ran out. Left out for one that ended, or never started. */
  readonly cutOff?: true;
  /** What became of the command of an `exec` step, from a harness that serves them. The other fields say nothing then. */
  readonly command?: CommandEnd;
};

export type CommandEnd =
  /** It was not started: the harness would not (`refused`), or the system could not (`unstartable`). */
  | { readonly kind: "refused" | "unstartable"; readonly why: string }
  | {
      readonly kind: "ran";
      /** Its exit code, or minus the number of the signal that ended it. */
      readonly exit: number;
      /** Its time was up, and it was ended. */
      readonly timedOut: boolean;
      readonly durationMs: number;
      readonly stdout: Printed;
      readonly stderr: Printed;
    };

/** One stream of a command and its byte count: one longer than were to be kept is its first and last half, and `head` is all of any
 * other. */
export type Printed = { readonly bytes: number; readonly head: string; readonly tail?: string };

/** What a child is started with, as plain data: every field is a string the graph named or a bound the engine folded. */
export type ChildLaunch =
  | { readonly kind: "agent"; readonly input: AgentLaunch }
  | { readonly kind: "gate"; readonly input: GateLaunch }
  | { readonly kind: "exec"; readonly input: ExecLaunch };

/** One agent child: its prompt, route and caps; which cap binds is engine law, what each is worth in rounds is the harness's. */
export type AgentLaunch = {
  readonly prompt: string;
  readonly model: ModelSeat;
  /** The harness's profile it runs as, from a harness that says it has that one. */
  readonly profile?: string | undefined;
  /** What a person sees as the name of its session. */
  readonly title?: string | undefined;
  /** It may read and search, and every other tool is refused to it. */
  readonly readOnly?: true | undefined;
  /** It has no tools at all, and answers at once. */
  readonly singleCall?: true | undefined;
  readonly workDir: string;
  /** Wall seconds, counted from the moment the child starts. A wait for a seat may last as long again. */
  readonly wallS: number;
  /** The reply contract one correction is spent against; absent asks for no shape at all. */
  readonly schema?: ReplySchema | undefined;
  /** The reasoning ask, already reduced to what this engine can name. */
  readonly thinkingLevel?: ThinkingLevel | undefined;
  /** The engine's bound over the node's `max_turns` and `max_api_calls`, and which produced it: a tie is the round bound's answer. */
  readonly turnCap?: { readonly bound: "turns" | "apiCalls"; readonly value: number } | undefined;
  readonly maxApiCalls?: number | undefined;
  readonly maxInputTokens?: number | undefined;
  /** The re-drive caps, already defaulted. */
  readonly transientRetries: number;
  readonly boundedRetries: number;
};

/** One gate child: `id` is the node id an answer is keyed under; optional fields are `| undefined` so `JSON.stringify` drops the
 * absent ones. */
export type GateLaunch = {
  readonly id: NodeId;
  readonly question?: string | undefined;
  readonly options?: readonly string[] | undefined;
  /** Absent is a human gate: it holds for `holdTimeoutS` and releases to `defaultOption`. */
  readonly wait?: Wait | undefined;
  readonly holdTimeoutS?: number | undefined;
  readonly defaultOption?: string | undefined;
  readonly cwd: string;
};

/** The command of one `exec` step, with every bound that its node left out. */
export type ExecLaunch = {
  readonly id: NodeId;
  readonly argv: readonly string[];
  /** Absolute. A link in it may still lead out of the run dir. */
  readonly cwd: string;
  /** For each start of it: cut off with its driver, it has all of this again. */
  readonly timeoutS: number;
  readonly stdin: string;
  /** The variables it gets beside those that every command has. */
  readonly env: readonly string[];
  readonly expectExit: readonly number[];
  readonly parse: NonNullable<ExecNode["parse"]>;
  /** By its path in the run dir. */
  readonly readFile?: string | undefined;
};

/** The ladder's state for one attempt beside the agent's launch: `waiting` is a variant because only a backoff has an instant and
 * only a wait for a seat stops the clock. */
export type AttemptCheckpoint = {
  /** The wall: the instant this attempt dies whoever is standing. */
  readonly deadlineMs: number;
  /** The one correction retry, spent once. */
  readonly retried: boolean;
  /** Spawn attempts spent, 1-based — the number the record publishes as `attempts`. */
  readonly attempts: number;
  /** Re-drives spent on each rung, stored so restarts cannot amplify past the bound the author set. */
  readonly transientRetries: number;
  readonly boundedRetries: number;
  /** Rounds lost with their harness and asked again, stored for the same reason. */
  readonly resumed: number;
  /** When this attempt's prompt was asked for, and once its round is heard of, when it was sent: an `answer.json` from before is not
   * adopted for this one. */
  readonly attemptStartedMs: number;
} & (
  | { readonly waiting: "round" }
  /** `note` is what the re-drive is to be asked when that is not the launch's own prompt, and `why` what the round before it ended
   *  with. */
  | { readonly waiting: "backoff"; readonly retryUntilMs: number; readonly note?: string; readonly why?: string }
  /** Asked and seatless since `sinceMs`: `deadlineMs` stands still until it gets one, and `note` is what it is asked when not the
   * launch's own prompt. */
  | { readonly waiting: "seat"; readonly sinceMs: number; readonly note?: string }
);

/** A gate's park: `held` is a variant so a park cannot claim a probe it never asked for, and `probing` means that probe is owed. */
export type GateCheckpoint =
  | { readonly held: "ask" }
  | { readonly held: "waiting"; readonly parkedMs: number; readonly armedUntilMs?: number }
  | { readonly held: "probing"; readonly parkedMs: number; readonly armedUntilMs?: number
      readonly probe: { readonly attempt: number; readonly deadlineMs: number
        readonly last: ProbeResult } }
  /** A terminal commit drops the checkpoint, so this arm never reaches a store; it answers an event re-delivered to a settled gate
   * with the record it holds. */
  | { readonly held: "settled"; readonly result: Settled };
