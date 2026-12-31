import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isJsonObject } from "../packages/core/src/json.ts";

import type { JsonObject, JsonValue } from "../packages/core/src/grammar/types.ts";

export type { JsonValue, JsonObject };

/** One file found under a node's work dir, with what the disk says of it. */
export type FileFact = {
  readonly name: string;
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly mtimeMs: number;
};

/** How the turn ended: `answer` finished it, `tool` asked for a tool, `error` failed, `cut` ended without a word. */
export type Reply = {
  readonly text: string;
  readonly calls: number;
  readonly stop: string;
};

/** One drive of a child: the prompt weef admitted, every reply it drew, and how its round ended. */
export type Attempt = {
  readonly prompt: string;
  readonly atMs: number;
  readonly replies: readonly Reply[];
  /** The last that the round's program printed. */
  readonly saidMs: number;
  /** When the round ended: its exit, or the moment weef ended it. */
  readonly endMs: number;
  /** The host wrote `capped` in the round's folder: the replies had gone past `max_turns`. */
  readonly capped: boolean;
  /** The round's process left no exit status: weef ended it. */
  readonly killed: boolean;
  /** The adapter's own word for how the round ended (`complete`, `turn-limit`, `model-error`), or `none`. */
  readonly ended: string;
};

/** One child as the run folder shows it: its drives and the span they cover. */
export type Child = {
  readonly attempts: readonly Attempt[];
  /** When its first prompt was sent, which is what its wall is counted from. */
  readonly startMs: number;
  readonly endMs: number;
  readonly killed: boolean;
};

/** Everything one node's spawn left on disk. Keyed by the node's directory under `work`: `w` for a solo node, `fan.2` for a fan-out item. */
export type NodeEvidence = { readonly dir: string; readonly files: readonly FileFact[] };

export type Evidence = {
  readonly wof: string;
  /** The run's store, `run.sqlite`, in the run's folder. */
  readonly storePath: string;
  readonly runId: string;
  /** The weef home the run was started in. */
  readonly workRoot: string;
  /** The run's `run` folder: records, nodes and the files a child wrote by a path of the run's. */
  readonly runDir: string;
  /** The published trace, exactly as `weef` gives it for this run. */
  readonly trace: JsonObject;
  /** The node records in the run folder, by node id, as `weef` wrote them. */
  readonly records: Readonly<Record<string, JsonObject>>;
  readonly nodes: Readonly<Record<string, NodeEvidence>>;
  /** Whether the harness ends an agent at `max_turns` by itself. For one that does not, weef counts its replies. */
  readonly keepsMaxTurns: boolean;
  /** The WOF as it was launched. */
  readonly graph: JsonObject;
  /** Each child's prompt and replies, read from the run's rounds and not from any record weef wrote. */
  readonly children: Readonly<Record<string, Child>>;
  readonly bindings: Readonly<Record<string, string>>;
  /** The gate values the runner delivered, by gate node id. */
  readonly gateAnswers: Readonly<Record<string, string>>;
  readonly wallMs: number;
  /** False when the proof's budget expired while the run was still parked. */
  readonly finished: boolean;
  /** Why the runner refused to launch the run at all, when it did. */
  readonly refusal?: string;
  /** When the runner let go of the run and this evidence was taken. */
  readonly judgedAt: string;
};

/** `fail`: weef broke a law or the run could not be judged; `inconclusive`: none broken, but a model never did the thing. */
type Outcome = "pass" | "fail" | "inconclusive";
export type Verdict = { readonly outcome: Outcome; readonly reason: string; readonly evidence?: Record<string, JsonValue> };
type Predicate = (e: Evidence) => Verdict;

/** A declared proof: how to drive its WOF, and how to judge the run. */
export type Suite = {
  readonly check: Predicate;
  readonly answers?: Readonly<Record<string, string>>;
  readonly bindings?: Readonly<Record<string, string>>;
  /** How long a driver waits before it comes back to an expired-hold run and drives it again. */
  readonly redriveAfterMs?: number;
};

/** One failed law. `check` collects them so a predicate reports every break, not just the first. */
export function expect(failures: string[], ok: boolean, law: string, got: JsonValue | undefined = undefined): boolean {
  if (!ok) failures.push(law + (got === undefined ? "" : ` (got ${JSON.stringify(got)})`));
  return ok;
}

/** A thing only the model could do; missing it makes the run inconclusive. */
export function needs(unmet: string[], ok: boolean, what: string, got: JsonValue | undefined = undefined): boolean {
  return expect(unmet, ok, what, got);
}

/** A broken law outranks an unmet need: what weef did wrong stays wrong whatever the model skipped. */
export function verdictOf(
  wof: string, failures: readonly string[], unmet: readonly string[], evidence?: Record<string, JsonValue>,
): Verdict {
  const outcome = failures.length > 0 ? "fail" : unmet.length > 0 ? "inconclusive" : "pass";
  const said = outcome === "fail" ? failures.join("; ")
    : outcome === "inconclusive" ? `not put to the test: ${unmet.join("; ")}` : "every law held";
  return { outcome, reason: `${wof}: ${said}`, ...(evidence === undefined ? {} : { evidence }) };
}

export function traceNode(e: Evidence, id: string): JsonObject | undefined {
  const nodes = e.trace["nodes"];
  if (nodes === null || typeof nodes !== "object" || Array.isArray(nodes)) return undefined;
  const entry = (nodes as JsonObject)[id];
  return isJsonObject(entry) ? entry : undefined;
}

/** The published status of one node, or `absent` when the trace carries no entry for it. */
export function status(e: Evidence, id: string): string {
  const entry = traceNode(e, id);
  return entry === undefined ? "absent" : String(entry["status"] ?? "absent");
}

export function outputOf(e: Evidence, id: string): JsonObject | undefined {
  const output = traceNode(e, id)?.["output"];
  return output !== null && typeof output === "object" && !Array.isArray(output) ? (output as JsonObject) : undefined;
}

export function field(e: Evidence, id: string, key: string): JsonValue | undefined {
  return outputOf(e, id)?.[key];
}

export function record(e: Evidence, id: string): JsonObject | undefined {
  return e.records[id];
}

/** The answer list a reader of `<fan>.items` is handed: the stored `items`, else the rows whose status
 *  serves (`done` or `partial`); `undefined` when the output is no fan aggregate. */
export function fanItemsView(output: JsonValue | undefined): JsonValue[] | undefined {
  if (!isJsonObject(output)) return undefined;
  const stored = output["items"];
  if (Array.isArray(stored)) return stored;
  const rows = output["all_results"];
  if (!Array.isArray(rows)) return undefined;
  return rows
    .filter((row): row is JsonObject =>
      isJsonObject(row) && (row["status"] === "done" || row["status"] === "partial"))
    .map((row) => row["output"] ?? null);
}

export function errorClass(e: Evidence, id: string): string {
  return String(traceNode(e, id)?.["error_class"] ?? "");
}

export function errorText(e: Evidence, id: string): string {
  return String(traceNode(e, id)?.["error"] ?? "");
}

export function verdict(e: Evidence): string {
  return String(e.trace["verdict"] ?? "");
}

export function runnerExit(e: Evidence): string {
  return String(e.trace["runner_exit"] ?? "");
}

export function skippedList(e: Evidence): readonly string[] {
  const list = e.trace["skipped"];
  return Array.isArray(list) ? list.map((entry) => String(entry)) : [];
}

export function fileOf(e: Evidence, dir: string, name: string): FileFact | undefined {
  return e.nodes[dir]?.files.find((f) => f.name === name);
}

export function fileText(e: Evidence, dir: string, name: string): string | undefined {
  const fact = fileOf(e, dir, name);
  return fact === undefined ? undefined : readText(fact.path);
}

/** A file's JSON, or nothing when it is absent or does not parse. */
export function fileJson(e: Evidence, dir: string, name: string): JsonValue | undefined {
  return parsed(fileText(e, dir, name) ?? "");
}

function sha256Hex(text: string | Uint8Array): string {
  return createHash("sha256").update(text).digest("hex");
}

function parsed(text: string): JsonValue | undefined {
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return undefined;
  }
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** Every drive of one child, oldest first: `w` for a solo node, `fan.2` for a fan item. */
export function attemptsOf(e: Evidence, key: string): readonly Attempt[] {
  return e.children[key]?.attempts ?? [];
}

/** Whether anything at all was started for a node: a round of its own, or a work dir. */
export function spawned(e: Evidence, key: string): boolean {
  return key in e.children || key in e.nodes;
}

/** The prompt weef opened the child with. */
export function promptOf(e: Evidence, key: string): string {
  return attemptsOf(e, key)[0]?.prompt ?? "";
}

/** The blocks of the prompt's `## Inputs` section by label; a block cut for length comes back as text. */
export function inputsOf(e: Evidence, key: string): Readonly<Record<string, JsonValue>> {
  const section = /\n## Inputs\n\n([\s\S]*?)\n\nYour working directory /u.exec(promptOf(e, key))?.[1] ?? "";
  return Object.fromEntries([...section.matchAll(/^(\S.*)\n```json\n([\s\S]*?)\n```$/gmu)]
    .map(([, label, body = ""]) => [String(label), parsed(body) ?? body]));
}

/** One node's row in a sentence, for the reason a run was inconclusive. */
export function rowNote(e: Evidence, id: string): string {
  const error = errorText(e, id);
  return error === "" ? status(e, id) : `${status(e, id)}: ${error}`;
}

/** The output as the record holds it, before the trace dropped bookkeeping names. */
export function storedOutput(e: Evidence, id: string): JsonValue | undefined {
  const kept = record(e, id);
  return kept === undefined ? traceNode(e, id)?.["output"] : kept["output"];
}

/** Two JSON values, whatever order their keys were written in. */
export function sameJson(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  return isDeepStrictEqual(a, b);
}

/** The run dir fact for a run-relative path, read straight off the disk. */
export function runFileOf(e: Evidence, relPath: string): FileFact | undefined {
  const full = join(e.runDir, ...relPath.split("/"));
  let bytes: Buffer;
  try {
    bytes = readFileSync(full);
  } catch {
    return undefined;
  }
  const stat = statSync(full);
  return { name: relPath, path: full, bytes: bytes.byteLength, sha256: sha256Hex(bytes), mtimeMs: stat.mtimeMs };
}
