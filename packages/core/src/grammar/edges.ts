import { isJsonObject, pyList, pyRepr } from "../json.ts";
import { argvResidency, type JudgedProgram } from "./argv.ts";
import type { ValidateEnv } from "./env.ts";
import type { GraphError } from "./errors.ts";
import { afterIds, type LaneWalls } from "./graph-walk.ts";
import { readRef, ambiguousRefMsg } from "./refs.ts";
import { JOIN_WAITS, ON_SKIP, WAIT_KEYS, WAIT_TIMEOUT_DEFAULT_S, type NodeId } from "./types.ts";
import { parseWhen, whenRefs } from "./when.ts";
import { blank, declaredNonNull, hasKey, isArr, isNum, isStr, jsonList, nodeId, obj, stringWhenPresent, truthy, wrongKey } from "./wire.ts";

// `declaredNonNull()` needs a non-null value (`when: null` is no predicate); `hasKey()` is the key
// alone (`after_partial: null` is a defect).

/** A node as the author wrote it, before any normalization. Keys are checked, never trusted. */
type Raw = Readonly<Record<string, unknown>>;

export type NodeCtx = {
  /** Every declared node id, including ids that failed their own checks. */
  readonly nodeIds: ReadonlySet<string>;
  /** Whether `target` is upstream of this node in its `after` closure; empty when that was malformed. */
  ancestorHas(target: string): boolean;
  /** The same question on the `requires` reading; the two part only on a twice-declared id. */
  requiresAncestorHas(target: string): boolean;
  /** Raw node objects by id, for cross-node checks (e.g. a `requires` head's type). */
  readonly nodes: ReadonlyMap<string, Raw>;
  readonly walls: LaneWalls;
  readonly env: ValidateEnv;
  /** Told of each file a gate's check names by a bare name, as the check is judged. */
  readonly judged: (program: GateProgram) => void;
};

/** One of the files that the check of `gate` starts. */
export type GateProgram = JudgedProgram & { readonly gate: NodeId };

/** One rejection row; the validator whose rules emit it discharges the node-name claim. */
const row = (node: string, field: string, msg: string): GraphError => ({
  node: nodeId(node),
  field,
  msg,
});

/** Message prose quotes the offending value; JSON quoting keeps the one quote style. */
function show(v: unknown): string {
  return v === undefined ? "None" : JSON.stringify(v) ?? String(v);
}

// The closed sets are `types.ts`'s rows, so a refusal's list and its membership test cannot name different values.
const NODE_KEY = new Set<string>(WAIT_KEYS);
const BOUNDS: readonly [string, number][] = [["wait_s", 86400], ["every_s", 3600], ["timeout_s", 86400], ["check_timeout_s", 86400]];

// The fields a gate's record can hold, closed, from what the gate declares; `test/gate-fields.test.ts` compares.
function gateCommittedFields(node: Raw): readonly string[] | null {
  const patches = Object.values(obj(node["by"]) ?? {}).flatMap((cases) => Object.values(obj(cases) ?? {})).filter(isJsonObject);
  const declared = (key: string): unknown[] => [node, ...patches].map((from) => declaredNonNull(from, key)).filter((v) => v !== undefined);
  const declares = (key: string): boolean => declared(key).length > 0;
  const waits = declared("wait");
  if (!waits.every(isJsonObject)) return null;
  const fields = ["answer"];
  if (declares("options")) fields.push("answer_detail", "answer_raw");
  // Only a gate that can open without a person says that a machine opened it.
  if (declares("wait") || (declares("default_option") && declares("hold_timeout"))) fields.push("_machine");
  if (declares("wait")) fields.push("waited_s");
  if (waits.some((wait) => truthy(wait["until_argv"]))) fields.push("attempt", "last_exit", "stdout_tail", "stderr_tail");
  // A gate that skips without `pass` publishes nothing into `out.<gate>`.
  if (truthy(declaredNonNull(node, "when")) && node["on_skip"] === "pass") fields.push("gate", "when");
  return fields.sort();
}

/** The one gate-head `when`-ref lint, read by the door's refusal and the warning channel alike. */
export function gateWhenRefIssue(token: string, headId: string, head: Raw, seg: string):
  readonly ["unknown_field" | "pass_skip_answer", string] | null {
  if (head["type"] !== "gate") return null;
  const fields = gateCommittedFields(head);
  if (fields === null) return null;
  if (!fields.includes(seg))
    return ["unknown_field",
      `when ref ${pyRepr(token)}: ${pyRepr(headId)} is a gate — no committed gate record ` +
      `(release or when-skip) carries a ${pyRepr(seg)} field (the gate output field set is closed: ` +
      `${pyList(fields)}) — the ref resolves to None and this branch is dead if it requires that field`];
  if (seg === "answer" && truthy(declaredNonNull(head, "when")) && head["on_skip"] === "pass")
    return ["pass_skip_answer",
      `when ref ${pyRepr(token)}: answer is unavailable when ${pyRepr(headId)} skips with ` +
      "on_skip=pass; it is only present on release"];
  return null;
}

type WaitRow = { readonly field: string | null; readonly msg: string };

/** One row per `wait` defect; `field: null` names the block itself. */
function waitSpecErrors(id: string, w: unknown, { env, judged }: NodeCtx): WaitRow[] {
  const out: WaitRow[] = [];
  const bad = (field: string | null, msg: string): void => { out.push({ field, msg }); };
  if (!isJsonObject(w)) return [{ field: null, msg: "must be an object" }];
  for (const key of Object.keys(w).filter((k) => !NODE_KEY.has(k)).sort())
    bad(key, wrongKey(key, WAIT_KEYS, "a wait", `unknown key ${show(w[key])}; allowed: ${show([...WAIT_KEYS].sort())}`));
  if (declaredNonNull(w, "wait_s") === undefined && !truthy(w["until_argv"])) bad(null, "needs wait_s and/or until_argv");
  const off = new Set<string>();
  for (const [key, hi] of BOUNDS) {
    const v = declaredNonNull(w, key);
    if (v !== undefined && (!isNum(v) || v <= 0 || v > hi)) {
      bad(key, `${key} must be a number in (0, ${hi}]`);
      off.add(key);
    }
  }
  const ws = declaredNonNull(w, "wait_s");
  const ts = declaredNonNull(w, "timeout_s");
  if (isNum(ws) && !off.has("wait_s")) {
    if (ts !== undefined) {
      if (isNum(ts) && !off.has("timeout_s") && ts <= ws)
        bad("timeout_s", `timeout_s (${String(ts)}) must be greater than wait_s (${String(ws)}) — a deadline at or before the wait can never finish`);
    } else if (truthy(w["until_argv"]) && WAIT_TIMEOUT_DEFAULT_S <= ws) {
      const cap = BOUNDS.find(([key]) => key === "timeout_s")?.[1] ?? ws;
      const advice = ws < cap
        ? "write a timeout_s above the wait_s"
        : `wait_s is at the ${String(cap)} cap; lower wait_s below ${String(cap)}`;
      bad("timeout_s",
        `timeout_s (${String(WAIT_TIMEOUT_DEFAULT_S)} by default) must be greater than wait_s (${String(ws)}) — a deadline at or before the wait can never finish; ${advice}`);
    }
  }
  if (declaredNonNull(w, "check_timeout_s") !== undefined && !truthy(w["until_argv"]))
    bad("check_timeout_s", "check_timeout_s bounds an until_argv attempt; this wait has no until_argv");
  const argv = declaredNonNull(w, "until_argv");
  if (argv !== undefined && (!isArr(argv) || argv.length === 0 || !argv.every((a) => isStr(a) && a !== "")))
    bad("until_argv", "until_argv must be a non-empty list of strings (fixed argv, no shell)");
  else if (isArr(argv) && argv.length > 0) {
    const { findings, programs } = argvResidency(argv as readonly string[], env, true);
    for (const f of findings)
      bad("until_argv", `argv[${f.index}] ${show(f.entrypoint)} is not resident (${f.status}: ${f.detail}); ` +
        "use a stable install root");
    for (const program of programs) judged({ gate: nodeId(id), ...program });
  }
  return out;
}

function holdWallErrors(id: string, node: Raw, ctx: NodeCtx): GraphError[] {
  // Only a gate's positive `hold_timeout` is decidable here; the per-node rule names the other shapes.
  const hold = node["type"] === "gate" ? declaredNonNull(node, "hold_timeout") : undefined;
  if (!isNum(hold) || hold <= 0) return [];
  const { maxWall } = ctx.walls;
  if (maxWall === undefined || hold <= maxWall || !ctx.walls.anyBelow(id)) return [];
  return [row(id, "hold_timeout",
    `hold_timeout ${hold} exceeds the enclosing graph's max lane wall ${maxWall}s — every consumer ` +
    `lane of this gate dies at its wall before the hold can release (#475); raise the consumer ` +
    `timeout(s) to >= ${hold} or lower hold_timeout`)];
}

export function gateErrors(id: string, node: Raw, ctx: NodeCtx): GraphError[] {
  const out: GraphError[] = [];
  const kind = node["type"];

  const wait = declaredNonNull(node, "wait");
  if (wait !== undefined) {
    if (kind === "join") {
      if (!(JOIN_WAITS as readonly string[]).includes(wait as string))
        out.push(row(id, "wait", `join wait ${show(wait)} invalid; allowed: ${jsonList(JOIN_WAITS)}`));
    } else if (kind === "gate") {
      for (const e of waitSpecErrors(id, wait, ctx))
        out.push(row(id, e.field === null ? "wait" : `wait.${e.field}`, `gate node wait: ${e.msg}`));
    } else {
      out.push(row(id, "wait", "only gate nodes take wait"));
    }
  }

  if (kind === "gate") {
    const opts = declaredNonNull(node, "options");
    if (opts !== undefined && (!isArr(opts) || opts.length === 0 || !opts.every((o) => isStr(o) && !blank(o))))
      out.push(row(id, "options",
        "gate options must be a non-empty list of non-empty strings (or omit the key for a free-form answer)"));
    const opt = declaredNonNull(node, "default_option");
    if (opt !== undefined) {
      if (!isStr(opt) || blank(opt)) out.push(row(id, "default_option", "default_option must be a non-empty string"));
      else if (!isArr(opts) || !opts.includes(opt))
        out.push(row(id, "default_option", `default_option ${show(opt)} must be one of the gate's options`));
      if (wait !== undefined)
        out.push(row(id, "default_option", "default_option applies to human gates, not machine wait-gates"));
    }
    if (declaredNonNull(node, "question") !== undefined && wait !== undefined)
      out.push(row(id, "question", "question applies to human gates, not machine wait-gates"));
    const hold = declaredNonNull(node, "hold_timeout");
    if (hold !== undefined && (!isNum(hold) || hold <= 0))
      out.push(row(id, "hold_timeout", "hold_timeout must be a positive number of seconds"));
    if (hasKey(node, "question") && !isStr(node["question"]))
      out.push(row(id, "question", `question ${show(node["question"])} must be a string`));
    if (hasKey(node, "context")) {
      const bad = stringWhenPresent(id, "context", node["context"]);
      if (bad !== null) out.push(bad);
    }
    out.push(...holdWallErrors(id, node, ctx));
  }
  return out;
}

export function edgeErrors(id: string, node: Raw, ctx: NodeCtx): GraphError[] {
  const out: GraphError[] = [];
  const kind = node["type"];
  const decidable = kind === "gate" || kind === "agent";

  const osk = declaredNonNull(node, "on_skip");
  if (osk !== undefined && decidable) {
    if (typeof osk !== "string" || !(ON_SKIP as readonly string[]).includes(osk))
      out.push(row(id, "on_skip", `on_skip ${show(osk)} invalid; allowed: ${jsonList(ON_SKIP)}`));
    else if (declaredNonNull(node, "when") === undefined)
      out.push(row(id, "on_skip", "on_skip needs a `when` (nothing else can skip the node)"));
  }

  // A false `when` owes the skip it took a justification, and only a `when` can take one.
  const av = declaredNonNull(node, "alternate_validation");
  if (av !== undefined && decidable) {
    if (declaredNonNull(node, "when") === undefined)
      out.push(row(id, "alternate_validation",
        "alternate_validation needs a `when` (only a false predicate can skip)"));
    else if (!isStr(av) || !ctx.nodeIds.has(av))
      out.push(row(id, "alternate_validation", `alternate_validation ${show(av)} must name an existing node`));
    else if (av === id)
      out.push(row(id, "alternate_validation", `alternate_validation ${show(av)} cannot name the node itself`));
  }
  if (hasKey(node, "skip_ok") && decidable) {
    if (typeof node["skip_ok"] !== "boolean")
      out.push(row(id, "skip_ok", "skip_ok must be a boolean (true = explicit opt-out from the skip ledger)"));
    else if (declaredNonNull(node, "when") === undefined)
      out.push(row(id, "skip_ok", "skip_ok needs a `when` (only a false predicate can skip)"));
  }

  if (hasKey(node, "after_partial")) {
    if (kind === "echo")
      out.push(row(id, "after_partial", "after_partial is meaningless on echo nodes (agent/gate/join only)"));
    else if (typeof node["after_partial"] !== "boolean")
      out.push(row(id, "after_partial",
        "after_partial must be a boolean (true = this node consumes a partial ancestor's harvest)"));
  }

  if (hasKey(node, "order_only")) {
    const oo = node["order_only"];
    if (kind === "echo")
      out.push(row(id, "order_only", "order_only is meaningless on echo nodes (agent/gate/join only)"));
    else if (!isArr(oo) || !oo.every((x) => isStr(x)))
      out.push(row(id, "order_only", "order_only must be a list of node ids (a subset of after)"));
    else {
      const after = afterIds(node);
      const stray = oo.filter((x) => !after.includes(x));
      if (stray.length > 0)
        out.push(row(id, "order_only", `order_only ids must also appear in after; not in after: ${show(stray)}`));
    }
  }

  const when = declaredNonNull(node, "when");
  if (when !== undefined && decidable) {
    if (!isStr(when)) out.push(row(id, "when", "when must be a string (bounded expression)"));
    else {
      const parsed = parseWhen(when);
      // A broken expression gets its own row and no head check: the tokenizer never told us where
      // its refs were.
      if (!parsed.ok) out.push(row(id, "when", parsed.msg));
      else
        for (const ref of whenRefs(parsed.when)) {
          const reading = readRef([String(ref.head), ...ref.path].join("."), ctx.nodeIds);
          if (reading.kind === "ambiguous") {
            out.push(row(id, "when", `when ref ${ambiguousRefMsg(ref.token, reading.head, reading.also)}`));
            continue;
          }
          if (!ctx.ancestorHas(reading.head))
            out.push(row(id, "when",
              `when ref ${show(ref.token)} head ${show(reading.head)} is not an existing node in its ` +
              "`after` ancestry (when must descend from it)"));
          else {
            // The first field segment is the committed-record question; deeper segments ride it.
            const field = reading.path[0];
            const head = ctx.nodes.get(reading.head);
            const issue = field === undefined || head === undefined ? null : gateWhenRefIssue(ref.token, reading.head, head, field);
            if (issue !== null && issue[0] === "unknown_field") out.push(row(id, "when", issue[1]));
          }
        }
    }
  }

  const ins = declaredNonNull(node, "inputs");
  if (ins !== undefined) {
    if (kind === "gate") out.push(row(id, "inputs", "gates cannot have inputs"));
    else if (!isArr(ins) || !ins.every((x) => isStr(x) && !blank(x)))
      out.push(row(id, "inputs", "inputs must be a list of non-empty ref strings"));
    else
      for (const ref of ins as readonly string[]) {
        const reading = readRef(ref, ctx.nodeIds);
        if (reading.kind === "ambiguous") {
          out.push(row(id, "inputs", `inputs ref ${ambiguousRefMsg(ref, reading.head, reading.also)}`));
          continue;
        }
        if (!ctx.ancestorHas(reading.head))
          out.push(row(id, "inputs",
            `inputs ref ${show(ref)} head ${show(reading.head)} is not an existing node in its ` +
            "`after` ancestry (inputs must descend from it)"));
      }
  }

  if (hasKey(node, "requires") && decidable) {
    const req = node["requires"];
    if (!isJsonObject(req) || Object.keys(req).length === 0)
      out.push(row(id, "requires",
        'requires must be a non-empty object {"<ancestor>": ["field", "dotted.path", ...]}'));
    else
      for (const [ancestor, paths] of Object.entries(req)) {
        if (!ctx.requiresAncestorHas(ancestor)) {
          out.push(row(id, "requires",
            `requires key ${show(ancestor)} is not an ancestor in this node's \`after\` closure ` +
            "(requires is an input edge: only committed upstream outputs may be required)"));
          continue;
        }
        if (!isArr(paths) || paths.length === 0) {
          out.push(row(id, `requires.${ancestor}`,
            `requires[${show(ancestor)}] must be a non-empty list of field path strings ` +
            '("field" or "dotted.path")'));
          continue;
        }
        paths.forEach((p, i) => {
          if (!isStr(p) || blank(p))
            out.push(row(id, `requires.${ancestor}`,
              `requires[${show(ancestor)}][${i}] ${show(p)} must be a non-empty field path string`));
        });
      }
  }
  return out;
}
