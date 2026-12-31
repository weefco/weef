import { extractJson, harvestAnswerFile, harvestOnDeath, replyIssues } from "../packages/core/src/engine/answer.ts";
import type { ReplySchema } from "../packages/core/src/grammar/types.ts";
import { isJsonObject } from "../packages/core/src/json.ts";
import {
  type Attempt, type Child, type Evidence, type JsonObject, type JsonValue, type Reply, type Suite,
  attemptsOf, expect, fanItemsView, fileOf, fileText, inputsOf, record, runFileOf, runnerExit, sameJson,
  skippedList, spawned, status, storedOutput, traceNode, verdict, verdictOf,
} from "./evidence.ts";

/** How far two clocks may disagree about which side of an instant something fell on. */
const SLACK_MS = 1000;
/** How long after a deadline the engine may still be acting on it. */
const PROMPT_MS = 5000;

/** One child's row, solo or fan item; a caught death keeps its class here too. */
type Row = {
  readonly status: string;
  readonly output: JsonValue | undefined;
  readonly errorClass: string;
  readonly error: string;
  readonly attempts: JsonValue | undefined;
};

function everyRun(e: Evidence, fails: string[]): void {
  // A refused run has no rows, so this keeps other laws from calling it a model's miss.
  expect(fails, verdict(e) !== "refused" || defsOf(e).some((def) => def["rework"] !== undefined),
    "a graph is refused at launch only for a `rework` edge", e.refusal);
  for (const def of defsOf(e)) {
    const id = String(def["id"]);
    if (traceNode(e, id) === undefined) {
      expect(fails, e.refusal !== undefined || ruledOut(e, def), `${id}: a node leaves a row unless a \`where\` took it out`);
      continue;
    }
    if (def["type"] === "echo" && status(e, id) !== "pending") {
      expect(fails, status(e, id) === "done" && sameJson(storedOutput(e, id), def["output"]),
        `${id}: an echo commits its authored object verbatim`, storedOutput(e, id) ?? null);
    }
    if (isJsonObject(def["fanout"])) waveLaw(e, fails, id, def, def["fanout"]);
    else if (def["type"] === "agent") childLaw(e, fails, id, id, soloRow(e, id), def, bound(e, def, "schema"));
    censusLaw(e, fails, id, def);
  }
  releaseLaw(e, fails);
  closeLaw(e, fails);
}

function defsOf(e: Evidence): readonly JsonObject[] {
  const nodes = e.graph["nodes"];
  return Array.isArray(nodes) ? nodes.filter(isJsonObject) : [];
}

/** Whether a `where` that failed at launch took a node out, itself or by way of a parent. */
function ruledOut(e: Evidence, def: JsonObject): boolean {
  return def["where"] !== undefined || listOf(def["after"]).some((dep) => {
    const parent = defsOf(e).find((each) => each["id"] === dep);
    return parent !== undefined && traceNode(e, dep) === undefined && ruledOut(e, parent);
  });
}

/** What bounds one child: the node's own key, else the graph's default. */
function bound(e: Evidence, def: JsonObject, key: string): JsonValue | undefined {
  const defaults = e.graph["defaults"];
  return def[key] ?? (isJsonObject(defaults) ? defaults[key] : undefined);
}

const listOf = (value: JsonValue | undefined): string[] => (Array.isArray(value) ? value.map(String) : []);

function soloRow(e: Evidence, id: string): Row {
  const published = traceNode(e, id) ?? {};
  const output = storedOutput(e, id);
  const caught = isJsonObject(output) && output["skipped"] === "on_fail" ? output : undefined;
  return {
    status: status(e, id), output,
    errorClass: String(caught?.["caught_error_class"] ?? published["error_class"] ?? ""),
    // The trace publishes an exit handler's row without its error, and the record keeps it.
    error: String(caught?.["caught_error"] ?? published["error"] ?? record(e, id)?.["error"] ?? ""),
    attempts: record(e, id)?.["attempts"],
  };
}

function itemRow(row: JsonObject): Row {
  return {
    status: String(row["status"] ?? ""), output: row["output"], errorClass: String(row["error_class"] ?? ""),
    error: String(row["error"] ?? ""), attempts: row["attempts"],
  };
}

const isServed = (state: JsonValue | undefined): boolean => state === "done" || state === "partial";

const answeredIn = (attempt: Attempt): readonly Reply[] =>
  attempt.replies.filter((reply) => reply.stop !== "error" && reply.stop !== "cut" && reply.stop !== "death");

/** The reply that finishes the turn rather than asking for a tool round. */
const finishes = (reply: Reply): boolean => reply.stop === "answer";

const usedTool = (attempt: Attempt): boolean => attempt.replies.some((reply) => reply.calls > 0);

const saidIn = (attempt: Attempt): string => attempt.replies.map((reply) => reply.text).join("\n");

/** The last instant the round shows anything happening. */
function lastSeenMs(attempt: Attempt): number {
  return Math.max(attempt.atMs, attempt.endMs);
}

/** How long the run went on after one child's last word, to the moment it was judged. */
export function heldMs(e: Evidence, key: string): number {
  return Date.parse(e.judgedAt) - Math.max(0, ...attemptsOf(e, key).map(lastSeenMs));
}

/** What an attempt answered, when it finished on its own: the value, and why the schema refuses it. */
function answerOf(
  attempt: Attempt | undefined, schema: JsonValue | undefined,
): { readonly value: JsonValue | undefined; readonly issues: readonly string[] } | undefined {
  const final = attempt?.replies.at(-1);
  if (attempt === undefined || final === undefined || !finishes(final)) return undefined;
  const read = extractJson(saidIn(attempt));
  return read.kind === "answer"
    ? { value: read.value, issues: replyIssues(schema as ReplySchema | undefined, read.value) }
    : { value: undefined, issues: [read.error] };
}

/** Why each of a node's attempts was refused, oldest first: empty for one its schema took, or that died. */
export function refusalsOf(e: Evidence, id: string): readonly (readonly string[])[] {
  const def = defsOf(e).find((node) => node["id"] === id) ?? {};
  return attemptsOf(e, id).map((attempt) => answerOf(attempt, bound(e, def, "schema"))?.issues ?? []);
}

function childLaw(
  e: Evidence, fails: string[], id: string, key: string, row: Row, def: JsonObject, schema: JsonValue | undefined,
): void {
  const child = e.children[key];
  const attempts = child?.attempts ?? [];
  const first = attempts[0];
  const last = attempts.at(-1);
  if (child === undefined || first === undefined || last === undefined) {
    expect(fails, !isServed(row.status), `${key}: no model was asked, so there is no answer to serve`, row.status);
    const turnedAway = row.errorClass === "precondition" || row.errorClass === "cancelled";
    expect(fails, turnedAway || (row.status !== "failed" && row.errorClass === ""),
      `${key}: a child that never started was turned away by a precondition or its wave's quorum, and by nothing else`,
      { status: row.status, class: row.errorClass, error: row.error });
    return;
  }
  expect(fails, row.status !== "pending" && row.status !== "absent", `${key}: a child that ran leaves a row`, row.status);
  inputsLaw(e, fails, id, key, def);

  const cap = bound(e, def, "max_turns");
  const rounds = attempts.map((attempt) => answeredIn(attempt).length);
  if (typeof cap === "number") {
    // A harness that keeps the limit ends at it; otherwise an attempt already answered when weef looks is through.
    attempts.forEach((attempt, at) => {
      const heard = attempt.replies.filter((reply) => reply.stop !== "error").length;
      const through = !e.keepsMaxTurns && attempt.replies.at(-1)?.stop === "answer";
      expect(fails, attempt.capped ? heard > cap : through || (rounds[at] ?? 0) <= cap, `${key}: max_turns bounds every attempt`,
        { attempt: at + 1, cap, turns: heard, capped: attempt.capped });
    });
    expect(fails, row.errorClass !== "cap_exhausted" || last.capped || last.ended === "turn-limit",
      `${key}: a child dies of its turn cap only when it was ended there`, { class: row.errorClass, ended: last.ended });
  }

  const final = last.replies.at(-1);
  const wall = bound(e, def, "timeout");
  const late = typeof wall === "number" && lastSeenMs(last) - first.atMs >= wall * 1000 - SLACK_MS;
  if (typeof wall === "number") {
    const over = Math.max(...attempts.map((attempt) => lastSeenMs(attempt) - (attempt.atMs + wall * 1000)));
    expect(fails, over <= PROMPT_MS, `${key}: its wall bounds every attempt`, { wall_s: wall, over_ms: over });
    if (row.errorClass === "timeout" && child.killed) {
      const fellAfterMs = child.endMs - child.startMs;
      expect(fails, fellAfterMs >= wall * 1000 - SLACK_MS, `${key}: its wall does not fall before its time`, { wall_s: wall, fell_after_ms: fellAfterMs });
    }
  }
  if (last.killed) {
    const after = (e.nodes[key]?.files ?? []).filter((file) => file.mtimeMs > lastSeenMs(last) + SLACK_MS);
    expect(fails, after.length === 0, `${key}: a child weef ended does no more work behind the run's back`, after.map((file) => file.name));
  }

  // A caught death, a demoted author and a cancelled item publish no count.
  const counted = row.status !== "skipped" && row.errorClass !== "effect_receipt" && row.errorClass !== "cancelled";
  expect(fails, typeof row.attempts === "number" || !counted, `${key}: the row of a child that ran counts its attempts`, row.attempts ?? null);
  if (typeof row.attempts === "number") {
    // A re-drive is counted when it is owed, so a wall that falls during its wait counts one more than ran.
    const extra = row.attempts - attempts.length;
    expect(fails, extra === 0 || (extra === 1 && row.errorClass === "timeout"), `${key}: the record counts every attempt`,
      { record: row.attempts, driven: attempts.length });
  }

  const ceiling = def["max_api_calls"];
  const most = Math.max(...rounds);
  if (row.errorClass === "ceiling_exceeded" || (typeof ceiling === "number" && most > ceiling)) {
    // A ceiling counts one attempt and buys no other, so the attempt that crossed it is the last.
    const calls = rounds.at(-1) ?? 0;
    expect(fails, typeof ceiling === "number" && calls > ceiling && row.errorClass === "ceiling_exceeded",
      `${key}: a ceiling kills a child exactly when its calls exceed the number declared, in one attempt`,
      { ceiling: ceiling ?? null, calls, class: row.errorClass });
    expect(fails, row.output === undefined, `${key}: a ceiling death commits no answer`, row.output ?? null);
    return;
  }

  // A cancel is the wave's decision about a child that was still running: `cancelLaw` judges it.
  const cancelled = row.errorClass === "cancelled";
  const answer = answerOf(last, schema);
  if (answer === undefined) {
    expect(fails, row.status !== "done", `${key}: a child that was cut off or died never commits done`, row.status);
    if (final === undefined || cancelled) return;
    const capCut = last.capped || last.ended === "turn-limit";
    const cut = capCut ? "cap_exhausted" : last.killed ? "timeout" : undefined;
    expect(fails, cut === undefined || row.errorClass === cut, `${key}: a death is typed by what cut the child off`,
      { class: row.errorClass, cut: cut ?? null });
    if (cut === "timeout" && isHurried(e, key, child)) return;
    const retry = bound(e, def, "retry");
    const allowed = isJsonObject(retry) && typeof retry["bounded"] === "number" ? retry["bounded"] : 1;
    const died = attempts.filter((attempt) => usedTool(attempt) && answerOf(attempt, schema) === undefined).length;
    if (cut !== undefined && row.status !== "partial" && usedTool(last)) {
      expect(fails, died === allowed + 1, `${key}: a child cut off at work is driven again as often as its author allows, and no more`,
        { deaths: died, allowed });
    }
    if (row.status === "skipped" || row.errorClass === "effect_receipt") return;
    const left = leftBehind(e, key, last, schema);
    expect(fails, left === "unclear" || (row.status === "partial") === (left !== undefined),
      `${key}: a dead child is partial exactly when it left an answer that fits`, { status: row.status, left: left ?? null });
    if (row.status === "partial" && left !== "unclear") {
      expect(fails, sameJson(row.output, left), `${key}: a partial row carries the answer the child left`, row.output ?? null);
    }
    return;
  }
  if (answer.issues.length > 0) {
    expect(fails, row.status !== "done", `${key}: an answer the schema refuses never commits done`, answer.issues as JsonValue);
    if (cancelled || late) return;
    const refusals = attempts.filter((attempt) => (answerOf(attempt, schema)?.issues.length ?? 0) > 0).length;
    expect(fails, refusals === 2 && row.errorClass === "schema",
      `${key}: a refused answer buys exactly one correction, and a second refusal is typed schema`,
      { refusals, class: row.errorClass });
    expect(fails, row.error.includes(answer.value === undefined ? "no parseable json" : "failed schema validation"),
      `${key}: a refusal names the check the answer failed`, row.error);
    return;
  }
  const demoted = row.errorClass === "effect_receipt";
  expect(fails, row.status === "done" || demoted || cancelled || (late && row.errorClass === "timeout"),
    `${key}: the child finished with an answer that fits, so its row is done`, { status: row.status, class: row.errorClass });
  if (row.status !== "done" && !demoted) return;
  expect(fails, sameJson(row.output ?? null, isJsonObject(answer.value) ? answer.value : null),
    `${key}: the row carries the answer the child gave`, { row: row.output ?? null, child: answer.value ?? null });
}

/** Whether a child did something so shortly before its end that weef may have looked before it: what it did then binds nobody. */
const isHurried = (e: Evidence, key: string, { attempts, endMs }: Child): boolean =>
  [attempts.at(-1)?.saidMs ?? 0, ...(e.nodes[key]?.files ?? []).map((file) => file.mtimeMs)].some((atMs) => atMs > endMs - SLACK_MS);

/** What a dead child left: the last fenced object that fits, else an `answer.json` from the attempt;
 *  `unclear` when the kill or a file's age leaves either reading open. */
function leftBehind(e: Evidence, key: string, last: Attempt, schema: JsonValue | undefined): JsonObject | "unclear" | undefined {
  if (last.replies.some((reply) => reply.stop === "cut")) return "unclear";
  const fits = schema as ReplySchema | undefined;
  const said = harvestOnDeath(saidIn(last), fits);
  const file = fileOf(e, key, "answer.json");
  if (said !== undefined || file === undefined) return said;
  const age = file.mtimeMs - last.atMs;
  if (age < 0 && age > -SLACK_MS && attemptsOf(e, key).length > 1) return "unclear";
  return age < -SLACK_MS ? undefined : harvestAnswerFile(fileText(e, key, "answer.json") ?? "", fits);
}

const ANCESTOR_GATE = " (ancestor gate answer)";

/** A child is told what its data parents committed, under their names, and nothing else. */
function inputsLaw(e: Evidence, fails: string[], id: string, key: string, def: JsonObject): void {
  const told = Object.entries(inputsOf(e, key));
  const [gates, given] = [told.filter(([label]) => label.endsWith(ANCESTOR_GATE)), told.filter(([label]) => !label.endsWith(ANCESTOR_GATE))];
  const owed = new Map<string, JsonValue | undefined>(id === e.graph["on_exit"] ? [["on_exit (run facts)", runFacts(e)]]
    : (Array.isArray(def["inputs"]) ? listOf(def["inputs"]) : dataParents(def)).map((ref) => [ref, resolved(e, ref)]));
  for (const [label] of gates) owed.set(label, storedOutput(e, label.slice(0, -ANCESTOR_GATE.length)));
  for (const [label, value] of told) {
    expect(fails, sameJson(value, owed.get(label)) || (typeof value === "string" && value.includes("…[truncated ")),
      `${key}: its prompt's Inputs carry \`${label}\` as it was committed`, value);
  }
  const silent = [...owed].filter(([label, value]) => value !== undefined && !told.some(([each]) => each === label)).map(([label]) => label);
  expect(fails, silent.length === 0, `${key}: its prompt's Inputs leave no data parent out`, { missing: silent, told: given.map(([label]) => label) });
}

const dataParents = (def: JsonObject): string[] =>
  listOf(def["after"]).filter((dep) => !listOf(def["order_only"]).includes(dep));

/** A ref's value off the records: `node`, `node.key`, or `fan.items`, the served answers in order. */
function resolved(e: Evidence, ref: string): JsonValue | undefined {
  const [head = "", ...path] = ref.split(".");
  if (!isServed(status(e, head))) return undefined;
  const output = storedOutput(e, head);
  const items = path[0] === "items" ? fanItemsView(output) : undefined;
  return (items === undefined ? path : path.slice(1))
    .reduce<JsonValue | undefined>((value, key) => (isJsonObject(value) ? value[key] : undefined), items ?? output);
}

function runFacts(e: Evidence): JsonValue {
  const failed = rowsOf(e).filter((id) => status(e, id) === "failed");
  return {
    run_status: verdict(e), failed_node_ids: failed,
    error_classes: Object.fromEntries(failed.map((id) => [id, traceNode(e, id)?.["error_class"] ?? null])),
  };
}

const effectsOf = (def: JsonObject): readonly JsonObject[] =>
  Array.isArray(def["effects"]) ? def["effects"].filter(isJsonObject) : [];

/** The census reads the disk; an author is demoted, keeping its answer, exactly when a declared file is unproven. */
function censusLaw(e: Evidence, fails: string[], id: string, def: JsonObject): void {
  const declared = effectsOf(def).filter((row) => typeof row["file"] === "string");
  const { status: state, errorClass, error } = soloRow(e, id);
  const rows = traceNode(e, id)?.["effect_receipts"];
  if (declared.length === 0) {
    expect(fails, rows === undefined, `${id}: a node that declared no file has no measured receipt`, rows ?? null);
    return;
  }
  if (!isServed(state) && errorClass !== "effect_receipt") return;
  const unproven = declared.filter((want, index) => {
    const file = String(want["file"]);
    const held = runFileOf(e, file);
    const proven = held !== undefined && held.bytes > 0 && held.bytes >= Number(want["min_bytes"] ?? 0)
      && (want["sha256"] === undefined || want["sha256"] === held.sha256);
    const row = Array.isArray(rows) ? rows[index] : undefined;
    const claim = isJsonObject(row) ? { file: row["file"], exists: row["exists"], sha256: row["sha256"], ok: row["ok"] } : null;
    expect(fails, sameJson(claim as JsonValue, { file, exists: held !== undefined, sha256: held?.sha256 ?? null, ok: proven }),
      `${id}: the receipt for ${file} is what the disk holds`, { row: row ?? null, disk: held?.sha256 ?? null });
    return !proven;
  }).map((want) => String(want["file"]));
  expect(fails, (errorClass === "effect_receipt") === (unproven.length > 0),
    `${id}: an author is demoted exactly when a file it declared is unproven`, { class: errorClass, unproven });
  expect(fails, unproven.every((file) => error.includes("effect_receipt_unproven") && error.includes(file)),
    `${id}: a demotion names its rule and every unproven path`, error);
}

/** An external effect needs one receipt naming the target, with `verdict: true` and readback equal to `expected-readback`. */
function unreceipted(e: Evidence): readonly string[] {
  return defsOf(e).filter((def) => {
    const id = String(def["id"]);
    const output = storedOutput(e, id);
    const given = isJsonObject(output) && Array.isArray(output["effect_receipts"]) ? output["effect_receipts"].filter(isJsonObject) : [];
    return status(e, id) !== "skipped" && effectsOf(def).filter((row) => typeof row["target"] === "string").some((want) => {
      const matches = given.filter((row) => row["target"] === want["target"]);
      const wanted = want["expected-readback"];
      return !(matches.length === 1 && matches[0]?.["verdict"] === true
        && matches[0]["expected-readback"] === wanted && matches[0]["actual-readback"] === wanted);
    });
  }).map((def) => String(def["id"]));
}

/** The wave's rows as the aggregate committed them, in dispatch order. */
export function waveRows(e: Evidence, id: string): readonly JsonObject[] {
  const output = storedOutput(e, id);
  const rows = isJsonObject(output) ? output["all_results"] : undefined;
  return Array.isArray(rows) ? rows.filter(isJsonObject) : [];
}

function waveLaw(e: Evidence, fails: string[], id: string, def: JsonObject, fan: JsonObject): void {
  const rows = waveRows(e, id);
  const state = status(e, id);
  if (rows.length === 0) {
    expect(fails, state !== "done", `${id}: a wave with no rows is not done`, state);
    return;
  }
  expect(fails, sameJson(rows.map((row) => row["item"] ?? null), fan["items"] ?? resolved(e, String(fan["items_from"]))),
    `${id}: the wave has one row per item, in the list's own order`, rows.map((row) => row["item"] ?? null));
  const schema = fan["schema"] ?? bound(e, def, "schema");
  rows.forEach((row, index) => { childLaw(e, fails, id, `${id}.${String(index)}`, itemRow(row), def, schema); });

  const served = rows.filter((row) => isServed(row["status"]));
  const cancelled = rows.filter((row) => row["error_class"] === "cancelled");
  const quorum = Number(fan["quorum"] ?? Math.floor(rows.length / 2) + 1);
  const bar = Math.min(quorum, rows.length - cancelled.length);
  expect(fails, (state === "done") === (served.length > 0 && served.length >= bar), `${id}: a wave is done exactly when its bar is met`,
    { state, served: served.length, bar });
  const output = storedOutput(e, id);
  if (state === "done" && isJsonObject(output)) {
    expect(fails, output["failed_items"] === rows.length - served.length - cancelled.length
        && output["cancelled_items"] === (cancelled.length === 0 ? null : cancelled.length),
      `${id}: the aggregate's counts are the counts of its rows`,
      { failed_items: output["failed_items"] ?? null, cancelled_items: output["cancelled_items"] ?? null });
    // A reader of `<fan>.items` is handed a list derived from the rows; a stored second copy could drift.
    expect(fails, !("items" in output), `${id}: the aggregate ships no stored \`items\` second copy`);
  }
  // The window opens when the quorum-th finished answer lands, and an answer counts until it closes.
  const children = rows.map((_row, index) => e.children[`${id}.${String(index)}`]);
  const finished = rows.flatMap((row, index) => (row["status"] === "done" ? [children[index]?.endMs ?? Number.POSITIVE_INFINITY] : []))
    .sort((a, b) => a - b);
  expect(fails, cancelled.length === 0 || finished.length >= quorum, `${id}: only a met quorum cancels a straggler`,
    { finished: finished.length, quorum });
  const closesMs = (finished[quorum - 1] ?? Number.POSITIVE_INFINITY) + Number(fan["quorum_drain_s"] ?? 0) * 1000;
  // The window shuts at a non-timeout kill, or a later node starting although the wave turned an item away.
  const shutMs = Math.min(...children.flatMap((child, index) => (child?.killed === true && rows[index]?.["error_class"] !== "timeout" ? [child.endMs] : [])),
    ...(cancelled.length === 0 ? [] : defsOf(e).filter((each) => listOf(each["after"]).includes(id))
      .map((each) => e.children[String(each["id"])]?.startMs ?? Number.POSITIVE_INFINITY)));
  expect(fails, shutMs >= closesMs - SLACK_MS, `${id}: its drain window does not close before its time`, { shut: shutMs, closes: closesMs });
  const drains = fan["quorum"] !== undefined || fan["quorum_drain_s"] !== undefined;
  rows.forEach((row, index) => {
    const key = `${id}.${String(index)}`;
    const last = attemptsOf(e, key).at(-1);
    if (row["error_class"] === "cancelled") cancelLaw(e, fails, key, row, closesMs);
    else if (drains && last !== undefined) {
      expect(fails, lastSeenMs(last) <= closesMs + PROMPT_MS, `${key}: an item still running when the window closes is cancelled`,
        { ended: lastSeenMs(last), closes: closesMs });
    }
  });
}

/** A cancelled item carries proof of what it left behind, or says it never started. */
function cancelLaw(e: Evidence, fails: string[], key: string, row: JsonObject, closesMs: number): void {
  const note = String(row["error"] ?? "");
  const last = attemptsOf(e, key).at(-1);
  expect(fails, row["status"] === "failed", `${key}: a cancelled item is a failed row, so no reader is served it`, row["status"] ?? null);
  const evidence = row["cancel_evidence"];
  if (!isJsonObject(evidence)) {
    expect(fails, !spawned(e, key) && note === "stopped before launch", `${key}: a straggler that ran is cancelled with evidence`, note);
    return;
  }
  const { log_bytes: bytes, work_files: files, agent_visible_output: visible } = evidence;
  const held = e.nodes[key]?.files ?? [];
  // The row counts the directory just before the child dies, so only files from that last moment may be missing.
  const cutMs = Math.max(last === undefined ? 0 : lastSeenMs(last), ...held.map((file) => file.mtimeMs));
  const settled = held.filter((file) => file.mtimeMs < cutMs - SLACK_MS).length;
  expect(fails, typeof files === "number" && files >= settled && files <= held.length,
    `${key}: \`work_files\` is what the straggler's directory holds`, { row: files ?? null, tree: held.length });
  expect(fails, typeof bytes === "number" && visible === (bytes > 0),
    `${key}: \`agent_visible_output\` is true exactly when \`log_bytes\` is above zero`, evidence);
  expect(fails, note.startsWith("cancelled: quorum already met") && (bytes === 0 && files === 0
      ? note.includes("no output on disk at quorum moment")
      : note.includes(`(log ${String(bytes)} bytes, workdir ${String(files)} files)`)),
    `${key}: the row's sentence tells the numbers it carries`, note);
  if (last !== undefined && answerOf(last, undefined) !== undefined) {
    expect(fails, lastSeenMs(last) >= closesMs - SLACK_MS, `${key}: an answer that landed inside the window owns its row`,
      { answered: lastSeenMs(last), closes: closesMs });
  }
}

const isClean = (state: string): boolean => state === "done" || state === "skipped";

/** The nodes the run is judged on, in the graph's order: every node it kept, less the exit handler. */
const rowsOf = (e: Evidence): readonly string[] =>
  defsOf(e).map((def) => String(def["id"])).filter((id) => traceNode(e, id) !== undefined && id !== e.graph["on_exit"]);

/** A node runs once its data parents settled clean; an order-only parent just has to be over, and a `partial` parent opts in. */
function releaseLaw(e: Evidence, fails: string[]): void {
  if (e.refusal !== undefined || verdict(e) === "pending") return;
  const holds = e.finished ? [] : runnerExit(e).replace(/^held at /u, "").split(",");
  for (const def of defsOf(e)) {
    const id = String(def["id"]);
    if (!rowsOf(e).includes(id)) continue;
    const open = dataParents(def).filter((dep) => !isClean(status(e, dep)));
    const waiting = listOf(def["after"]).filter((dep) => status(e, dep) === "pending");
    expect(fails, status(e, id) === "pending" || def["wait"] === "any" || waiting.length === 0, `${id}: nothing settles before its parents`, waiting);
    if (def["type"] === "agent" && spawned(e, id)) {
      expect(fails, open.every((dep) => status(e, dep) === "partial"), `${id}: nothing runs past a parent that did not finish`, open);
    }
    if (!runnerExit(e).startsWith("aborted by ") && status(e, id) === "pending") {
      expect(fails, (open.length > 0 || waiting.length > 0) !== holds.includes(id),
        `${id}: a node whose parents all finished is never left behind, unless it is the gate the run holds at`,
        { after: listOf(def["after"]), exit: runnerExit(e) });
    }
  }
}

/** The run ends on what its rows add up to, names those nodes in the graph's order, and runs its exit handler once. */
function closeLaw(e: Evidence, fails: string[]): void {
  if (e.refusal !== undefined) return;
  const exitId = e.graph["on_exit"];
  const ids = rowsOf(e);
  expect(fails, sameJson([...skippedList(e)], ids.filter((id) => status(e, id) === "skipped").sort()),
    "the skipped list is the skipped rows", [...skippedList(e)]);
  if (!e.finished || verdict(e) === "pending") return;
  const failed = ids.filter((id) => status(e, id) === "failed");
  const flagger = defsOf(e).find((def) => def["on_fail"] === "abort" && failed.includes(String(def["id"])));
  const owed = unreceipted(e);
  // A harvested partial closes a run as well as a done row does: what it blocks has failed by then.
  const exit = flagger !== undefined ? `aborted by ${String(flagger["id"])}`
    : failed.length > 0 ? `blocked by failed ${failed.join(",")}`
      : ids.some((id) => status(e, id) === "pending") ? undefined
        : owed.length > 0 ? `blocked by effect receipt ${owed.join(",")}` : "done";
  expect(fails, exit === undefined ? verdict(e) !== "done" : runnerExit(e) === exit && verdict(e) === (exit === "done" ? "done" : "failed"),
    "the run closes on what its rows add up to", { verdict: verdict(e), exit: runnerExit(e), rows: exit ?? "unfinished" });
  if (typeof exitId === "string") {
    expect(fails, spawned(e, exitId) && traceNode(e, exitId)?.["on_exit"] === true, "the exit handler runs after the verdict, whatever it was",
      traceNode(e, exitId) ?? null);
  }
  const result = e.trace["result"];
  const wanted = e.graph["result"];
  if (typeof wanted !== "string" || traceNode(e, wanted) === undefined) return;
  expect(fails, isJsonObject(result) && result["node"] === wanted && result["status"] === status(e, wanted)
      && sameJson(result["output"] ?? null, traceNode(e, wanted)?.["output"] ?? null),
    "`result` reads its own node's row", result ?? null);
}

/** One WOF's proof: the universal laws then `check`, which pushes broken laws to `fails` and missed model acts to `unmet`. */
export function proof(
  check: (e: Evidence, fails: string[], unmet: string[]) => Record<string, JsonValue>, how: Omit<Suite, "check"> = {},
): Suite {
  return { ...how, check: (e) => {
    const fails: string[] = [];
    const unmet: string[] = [];
    everyRun(e, fails);
    return verdictOf(e.wof, fails, unmet, check(e, fails, unmet));
  } };
}
