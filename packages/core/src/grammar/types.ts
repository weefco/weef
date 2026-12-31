import type { JsonValue } from "../json.ts";

export type { JsonValue } from "../json.ts";

export type NonEmpty<T> = [T, ...T[]];

export type NodeId = string & { readonly __brand: "NodeId" };

export type RunKey = string & { readonly __brand: "RunKey" };

export type Ref = string;

export type ReasoningLevel = string;

export type Budget = { readonly tokens: number };

type GrammarTag = "wf/1";

export const SHAPES = ["recon", "build", "review", "publish"] as const;
type Shape = (typeof SHAPES)[number];

/** Keyed by `SHAPES`, so a shape with no preset is a compile error; the key order is the order the sorted-preset row prints. */
export const SHAPE_PRESETS: Readonly<Record<Shape, { readonly max_turns: number; readonly timeout: number }>> = {
  recon: { max_turns: 100, timeout: 2400 }, build: { max_turns: 65, timeout: 1500 },
  review: { max_turns: 65, timeout: 2400 }, publish: { max_turns: 75, timeout: 1500 },
};

export const DEFAULT_SHAPE: Shape = "build";

/** The preset a name selects; `Object.hasOwn`, not `in`, so a prototype property is not a preset. */
export function shapePreset(name: unknown): { readonly max_turns: number; readonly timeout: number } | undefined {
  return typeof name === "string" && Object.hasOwn(SHAPE_PRESETS, name) ? SHAPE_PRESETS[name as Shape] : undefined;
}

/** How an agent works. `single_call` gives one answer and has no tools. */
export const AGENT_MODES = ["agent", "single_call"] as const;
type AgentMode = (typeof AGENT_MODES)[number];
export const SINGLE_CALL: AgentMode = "single_call";
/** One turn to answer and one to correct the answer. A step of this mode takes neither from a shape nor from `defaults`. */
export const SINGLE_CALL_PRESET = { max_turns: 2, timeout: 300 } as const;

export const HARVEST_POLICIES = ["strict", "validate"] as const;
type HarvestPolicy = (typeof HARVEST_POLICIES)[number];
// The only quorum policy a fan-out can author besides an authored `quorum`: wait for every item.
export const QUORUM_MODES = ["all"] as const;
type QuorumMode = (typeof QUORUM_MODES)[number];

export const ON_SKIP = ["pass", "prune"] as const;
type OnSkip = (typeof ON_SKIP)[number];

export const ON_FAIL_KEYWORDS = ["skip", "abort"] as const;

/** A node id names the fallback agent that catches the failure; the keywords win over an agent named `skip` or `abort`. */
export type OnFail = (typeof ON_FAIL_KEYWORDS)[number] | NodeId;

export type Retry = { readonly transient?: number; readonly bounded?: number };

/** An absent mode is `wall`; `work-metered` derives the resume wall from the work already done. */
export const RETRY_MODES = ["wall", "work-metered"] as const;
type RetryMode = (typeof RETRY_MODES)[number];

export type GraphRetry = { readonly mode?: RetryMode; readonly resume_floor_s?: number };

export const WAKE_TIERS = ["full", "quiet", "silent"] as const;
type WakeTier = (typeof WAKE_TIERS)[number];

export function isWakeTier(v: unknown): v is WakeTier {
  return typeof v === "string" && (WAKE_TIERS as readonly string[]).includes(v);
}

export type BeadClose = { readonly store: string; readonly id: string; readonly actor?: string };

export type DeclaredEffect = { readonly file: string; readonly sha256?: string; readonly min_bytes?: number }
  | { readonly target: string; readonly "expected-readback": string };

export type DeclaredEffects = NonEmpty<DeclaredEffect>;

type Rework = { readonly to: NodeId; readonly max_iters?: number };

export type Consolidate = { readonly from: NodeId; readonly batch?: number };

/** Exactly the keywords the harvester can enforce. `description` is prompt-only. */
export type ReplySchema = {
  readonly type?: SchemaType; readonly required?: string[];
  readonly properties?: Partial<Record<string, ReplySchema>>; readonly items?: ReplySchema;
  readonly description?: JsonValue; readonly enum?: NonEmpty<string> | NonEmpty<boolean> | NonEmpty<number>;
  readonly minItems?: number; readonly maxItems?: number; readonly minLength?: number; };

type SchemaType = "object" | "array" | "string" | "number" | "integer" | "boolean";

/** Re-shaped from the five wire keys so a wait with neither `wait_s` nor `until_argv` cannot be written; a block with both is a
 * `check` whose probing starts at `waitS`. */
export type Wait =
  | { readonly kind: "timer"; readonly waitS: number }
  | { readonly kind: "check"; readonly untilArgv: NonEmpty<string>;
      readonly waitS?: number; readonly everyS?: number; readonly timeoutS?: number;
      /** How long one try may take. Without it, a try has until the next one is due. */
      readonly checkTimeoutS?: number };

/** The parsed `when` expression: `out.<node>.<path>` becomes a `ref` so the validator can check the head against the after-closure
 * without reparsing. */
export type When =
  | { readonly kind: "outputs" }
  | { readonly kind: "ref"; readonly node: NodeId; readonly path: string[] }
  | { readonly kind: "lit"; readonly value: string | number | boolean | null }
  | { readonly kind: "cmp"; readonly op: CmpOp; readonly left: When; readonly right: When }
  | { readonly kind: "not"; readonly operand: When }
  | { readonly kind: "and" | "or"; readonly left: When; readonly right: When };

export type CmpOp = "==" | "!=" | ">" | ">=" | "<" | "<=";

export type WhereGate = { readonly param: RunKey; readonly in: NonEmpty<string> };

export type ByMap = Partial<Record<RunKey, Partial<Record<string, JsonObject>>>>;

export type JsonObject = { readonly [key: string]: JsonValue };

/** `items` is a plain array, NOT `NonEmpty`: a stored graph is read without the door, and zero items is the runtime's
 * `fanout_empty` fault. */
export type Fanout = {
  readonly items?: JsonValue[]; readonly items_from?: Ref; readonly goal?: string;
  readonly schema?: ReplySchema; readonly quorum?: number; readonly quorum_mode?: QuorumMode;
  readonly quorum_drain_s?: number;
  readonly ledger?: NonEmpty<LedgerRow>;
};

export type LedgerRow = string | { readonly source: string; readonly artifact?: LedgerArtifact };

type LedgerArtifact = { readonly file: string; readonly sha256?: string };

type NodeBase = { readonly id: NodeId; readonly after?: NodeId[] };

/** The two skip-justification keys both ride a `when`: a false `when` with neither owes a `skip_unvalidated` failure at the run's close. */
export type Scheduling = {
  readonly after_partial?: boolean; readonly order_only?: NodeId[];
  readonly requires?: Partial<Record<NodeId, NonEmpty<Ref>>>; readonly suite_proof?: boolean;
  readonly when?: When; readonly on_skip?: OnSkip;
  readonly alternate_validation?: NodeId; readonly skip_ok?: boolean;
};

export type ParamSeam = { readonly where?: WhereGate; readonly by?: ByMap };

/** `wait` and `keys` are refused on an agent; `route_verified`/`substrate_substituted` are engine-stamped and stripped at the door;
 * `rework` is grammar-legal, launch-refused. */
export type AgentNode = NodeBase & Scheduling & ParamSeam & {
  readonly type: "agent";
  readonly max_turns?: number; readonly timeout?: number;
  readonly max_api_calls?: number; readonly max_input_tokens?: number; readonly budget?: Budget;
  readonly reasoning?: ReasoningLevel; readonly shape?: Shape; readonly tier?: JsonValue;
  readonly goal?: string; readonly context?: string; readonly profile?: string; readonly repo?: string;
  readonly model?: string; readonly provider?: string; readonly toolsets?: Toolsets;
  readonly schema?: ReplySchema; readonly inputs?: NonEmpty<Ref>;
  readonly fanout?: Fanout; readonly consolidate?: Consolidate; readonly rework?: Rework;
  readonly retry?: Retry; readonly on_fail?: OnFail; readonly fallback_models?: NonEmpty<string>;
  readonly harvest_policy?: HarvestPolicy; readonly wake_tier?: WakeTier;
  readonly require_route?: boolean; readonly route_verified?: boolean;
  readonly substrate_substituted?: boolean; readonly resume_hint?: boolean;
  readonly display_title?: string; readonly read_only?: boolean; readonly mode?: AgentMode;
  readonly publishes?: boolean; readonly effects?: DeclaredEffects; readonly bead_close?: BeadClose;
};

export type Toolsets = NonEmpty<string> | string;

/** A gate answers, it does not act; a human gate omits `wait` and is held up to `hold_timeout`, and `default_option` is refused
 * beside `wait`. */
export type GateNode = NodeBase & Scheduling & ParamSeam & {
  readonly type: "gate";
  readonly question?: string; readonly options?: NonEmpty<string>; readonly context?: string;
  readonly default_option?: string; readonly hold_timeout?: number;
  readonly wait?: Wait; readonly wake_tier?: WakeTier;
};

/** Commits `output` verbatim at the wave boundary, zero spawn. */
export type EchoNode = NodeBase & ParamSeam & {
  readonly type: "echo";
  readonly output?: JsonValue; readonly publishes?: boolean;
  readonly effects?: DeclaredEffects; readonly bead_close?: BeadClose;
};

export type JoinNode = NodeBase & Pick<Scheduling, "after_partial" | "order_only"> & {
  readonly type: "join";
  /** label -> `<node>.<path>`; every head in the after-closure. */
  readonly keys: Record<string, Ref>;
  readonly wait?: JoinWait;
};

/** Runs one fixed command and no model. It commits what the command printed or, with `read_file`, what it left there. */
export type ExecNode = NodeBase & {
  readonly type: "exec";
  readonly argv: NonEmpty<string>;
  readonly cwd?: string; readonly timeout?: number; readonly stdin?: string; readonly parse?: ExecParse;
  readonly read_file?: string; readonly expect_exit?: NonEmpty<number>; readonly env?: NonEmpty<string>;
};

export const EXEC_PARSES = ["text", "json"] as const;
type ExecParse = (typeof EXEC_PARSES)[number];

export const JOIN_WAITS = ["terminal", "any"] as const;
type JoinWait = (typeof JOIN_WAITS)[number];

export type Node = AgentNode | GateNode | EchoNode | ExecNode | JoinNode;

/** The shared agent settings, baked where a node is silent (explicit key > shape preset > defaults); `context` is prepended once
 * with a "\n\n" seam. */
export type Defaults = {
  readonly schema?: JsonObject; readonly timeout?: number; readonly max_turns?: number;
  readonly reasoning?: ReasoningLevel; readonly provider?: string; readonly model?: string;
  readonly context?: string; readonly require_route?: boolean;
  readonly fallback_models?: NonEmpty<string>; readonly retry?: Retry;
  /** For the gates too. */
  readonly after_partial?: boolean;
};

/** `forbidden_models` unions the host's floor and matches on canonical ids. */
export type ModelPolicy = { readonly require_model?: boolean; readonly forbidden_models?: string[] };

export type Provenance = {
  readonly owner?: JsonValue; readonly version?: JsonValue; readonly source?: JsonValue;
  readonly saved_at?: JsonValue; readonly source_digest?: JsonValue;
};

export type RunContext = { readonly required?: NonEmpty<RunKey>; readonly defaults?: Partial<Record<RunKey, string>> };

export type Params = Partial<Record<RunKey, ParamDecl>>;

export type ParamDecl = ParamPin | ParamTune;

type ParamPin = { readonly kind: "pin"; readonly desc?: string };

type ParamTune = { readonly kind: "tune"; readonly desc?: string; readonly domain: NonEmpty<string>; readonly default?: string };

type Include = JsonValue;

/** `max_seats` 0 disables the host seat semaphore, else 4..64, and numeric strings are coerced; `result` is the verdict node and
 * never a gate; `on_exit` is a once-only postmortem. */
export type Graph = {
  readonly name?: string; readonly description?: string; readonly grammar?: GrammarTag;
  readonly nodes: NonEmpty<Node>; readonly concurrency?: number; readonly item_concurrency?: number;
  readonly budget?: Budget; readonly max_seats?: number; readonly requires_plugin?: string;
  readonly result?: NodeId; readonly on_exit?: NodeId; readonly model_policy?: ModelPolicy;
  readonly provenance?: Provenance; readonly run_context?: RunContext; readonly params?: Params;
  readonly include?: Include; readonly defaults?: Defaults; readonly retry?: GraphRetry;
  readonly wake_tier?: WakeTier;
};

/** The door's alive-proof stamp, spelled once: `parse` strips an author's copy and the route-intent law exempts the door's own. */
export const ROUTE_VERIFIED_KEY = "route_verified";

/** The wire keys of one `gate.wait` block; the list exists only to print a closed-set rejection. */
export const WAIT_KEYS = ["check_timeout_s", "every_s", "timeout_s", "until_argv", "wait_s"] as const;
// The two words a `wait` block is spelled with: the parser mints the block with them and the record a released machine gate commits
// names which wait ended.
export const WAIT_TIMER = "timer";
export const WAIT_CHECK = "check";
/** The `timeout_s` a check that names none gets: it bounds the whole park, not one try. */
export const WAIT_TIMEOUT_DEFAULT_S = 3600;

export const SCHEMA_KEYWORDS = ["description", "enum", "items", "maxItems", "minItems", "minLength",
  "properties", "required", "type"] as const satisfies readonly (keyof ReplySchema)[];

export const CONSOLIDATE_KEYS = ["batch", "from"] as const satisfies readonly (keyof Consolidate)[];
export const BEAD_CLOSE_KEYS = ["actor", "id", "store"] as const satisfies readonly (keyof BeadClose)[];
export const DECLARED_EFFECT_LOCAL_KEYS = ["file", "min_bytes", "sha256"] as const satisfies readonly (keyof Extract<DeclaredEffect, { file: string }>)[];
export const DECLARED_EFFECT_EXTERNAL_KEYS = ["expected-readback", "target"] as const satisfies readonly (keyof Extract<DeclaredEffect, { target: string }>)[];
export const RUN_CONTEXT_KEYS = ["defaults", "required"] as const satisfies readonly (keyof RunContext)[];
export const PARAM_KEYS = ["default", "desc", "domain", "kind"] as const satisfies readonly (keyof ParamPin | keyof ParamTune)[];
export const BUDGET_KEYS = ["tokens"] as const satisfies readonly (keyof Budget)[];
export const WHERE_KEYS = ["in", "param"] as const satisfies readonly (keyof WhereGate)[];
export const REWORK_KEYS = ["max_iters", "to"] as const satisfies readonly (keyof Rework)[];
export const LEDGER_ARTIFACT_KEYS = ["file", "sha256"] as const satisfies readonly (keyof LedgerArtifact)[];
