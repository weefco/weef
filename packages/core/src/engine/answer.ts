import type { JsonObject, JsonValue, ReplySchema } from "../grammar/types.ts";
import { isJsonObject, pyRepr, sortedPythonJson } from "../json.ts";
import { closest } from "../near.ts";
import { PROPERTY_SCHEMA_MSG } from "../grammar/laws.ts";
import { truthy } from "../grammar/wire.ts";
import type { Harvest } from "./state.ts";

/** The bytes a finished answer occupies in the child's log: the fenced block written exactly as the
 * child writes it — its json separators, sorted keys, trailing newline. */
export function answerFence(answer: JsonValue): string {
  return `\`\`\`json\n${sortedPythonJson(answer)}\n\`\`\`\n`;
}

const CONTRACT = "Finish your answer with ONE fenced ```json block holding your result. "
  + "No other fenced json blocks anywhere in your answer. If no structure fits, "
  + 'return {"result": "<your answer text>"}.';

const FAILURE_WORD = "If the work did not land, because a tool died or what was asked for is not met, end your answer with "
  + 'this line after the block: {"node_outcome": "failure"}. The step then fails, whatever the block holds.';

/** Whether a reply says of itself that its work did not land; the last word counts. */
export function saysItFailed(reply: string): boolean {
  return [...reply.matchAll(/\{\s*"node_outcome"\s*:\s*"(success|failure)"\s*\}/gu)].at(-1)?.[1] === "failure";
}

/** The dir sits TWO levels under the run dir, so the note names the run dir and the run-relative leaf;
 *  "write it in the run dir" reads as "in the root". */
function workDirNote(dir: string, runDir: string, step: { readonly effects: boolean; readonly tools: boolean }): string {
  if (!step.tools) return "";
  if (!step.effects) return `Your working directory is ${dir}. Files you need for yourself go there.`;
  const leaf = dir.slice(runDir.length + 1).split(/[\\/]/).join("/");
  return `Your working directory ${dir} is durable; write your artifact there first and append as you go. `
    + `A file you create with a relative path lands inside it, and the workflow proves a declared `
    + `effect by reading it under the run directory ${runDir}: a file named x here is proven as `
    + `${leaf}/x, so write inside your working directory, or it did not happen.`;
}

/** pi-ai hands a `FauxResponseFactory` the transcript and none of our metadata, so `faux.ts`
 * recovers the child through this sentence; the LAST whole note wins, `undefined` if none. */
export function workDirFromPrompt(prompt: string): string | undefined {
  return [...prompt.matchAll(/(?:^|\n\n)Your working directory (?:is )?(\S+?)(?:\. Files you need for yourself go there\.| is durable;[^\n]*?or it did not happen\.)(?=\n\n|$)/gu)]
    .at(-1)?.[1];
}

export const SCHEMA_PROMPT_CAP = 4000;

/** Over the cap the schema falls back to `required` plus every property name mapped to null, so an
 * array schema is an empty object, not a claim that the answer has no keys. */
function answerShapeNote(schema: ReplySchema | undefined): string {
  if (schema === undefined || Object.keys(schema).length === 0) return "";
  let compact: string;
  try {
    compact = JSON.stringify(schema);
  } catch {
    return "";
  }
  if (compact.length > SCHEMA_PROMPT_CAP) {
    const keys = Object.keys(schema.properties ?? {});
    const slim: JsonObject = {
      required: schema.required ?? [],
      properties: Object.fromEntries(keys.map((key) => [key, null])),
    };
    compact = JSON.stringify(slim);
  }
  return `\n\n## Required answer shape\n\`\`\`json\n${compact}\n\`\`\``;
}

function derivedContract(schema: ReplySchema | undefined): string {
  if (schema === undefined || Object.keys(schema).length === 0) return "";
  const required = (schema.required ?? []).filter((key) => typeof key === "string" && key !== "");
  if (required.length === 0) return "";
  const props = schema.properties ?? {};
  const types = required
    .map((key) => `${key}=${props[key]?.type ?? "any"}`)
    .join(", ");
  return `Reply with ONLY a fenced \`\`\`json block whose keys are: ${required.join(", ")} (types: ${types}).`;
}

export function agentPrompt(parts: {
  readonly goal: string;
  readonly context?: string | undefined;
  readonly inputs?: string | undefined;
  readonly workDir: string;
  readonly runDir: string;
  readonly schema?: ReplySchema | undefined;
  readonly builds?: boolean;
  readonly effects?: boolean;
  readonly tools?: boolean;
}): string {
  const blocks = [parts.goal];
  if (parts.context !== undefined && parts.context !== "") blocks.push(`## Context\n\n${parts.context}`);
  if (parts.inputs !== undefined && parts.inputs !== "") blocks.push(parts.inputs);
  const note = workDirNote(parts.workDir, parts.runDir, { effects: parts.effects === true, tools: parts.tools !== false });
  if (note !== "") blocks.push(note);
  return [blocks.join("\n\n"), answerShapeNote(parts.schema), derivedContract(parts.schema), CONTRACT, parts.builds === true ? FAILURE_WORD : ""]
    .filter((block) => block !== "")
    .join("\n\n");
}

/** The one retry's instruction: the refusal note first, then a redo, not a schema-only patch. */
export function correctionPrompt(note: string): string {
  return `${note}. Redo the work and return valid json.`;
}

export function turnLimitPrompt(limit: number, schema: ReplySchema | undefined): string {
  return `You have reached your limit of ${String(limit)} turns. You have as many again. `
    + `Do not start over. Finish with what you have and give your answer.${answerShapeNote(schema)}`;
}

/** The schema miss's note — also, once the one correction is spent, the record's error. */
export function schemaRefusalNote(issues: readonly string[]): string {
  return `Your previous answer failed schema validation: [${issues.map((issue) => pyRepr(issue)).join(", ")}]`;
}

/** The parse miss's note; `error` is `extractJson`'s refusal reason verbatim, and once the correction is spent the record's `error`. */
export function noParseNote(error: string): string {
  return `Your previous answer had no parseable json block (${error})`;
}

// TWO laws, and the site picks: a clean child is read by `extractJson`, a dead one by the
// harvest-on-death bar — FENCED only, the LAST fence, an object.

/** Above this size a reply with no decodable fence is not scanned at all; one constant for every
 * seat, so a recorded trace never depends on the machine. Never reintroduce a candidate-count cap. */
export const HARVEST_SCAN_MAX_BYTES = 256 * 1024;

export const NO_FENCE_ERROR = "no json fence found";

const TOOL_CALL_AS_TEXT_ERROR = "reply is a serialized tool call rendered as text "
  + "(tool-call-as-text; typed malformed turn; not harvestable)";

export type Extracted =
  | { readonly kind: "answer"; readonly value: JsonValue }
  | { readonly kind: "refused"; readonly error: string };

/** The bodies of the ```json fences, in order; one pattern for the whole fence would try every
 * newline of the blank run as start, costing the square of its length. */
function fenceBodies(text: string): string[] {
  const bodies: string[] = [];
  const marker = /```json(\s*)/g;
  for (let match = marker.exec(text); match !== null; match = marker.exec(text)) {
    const blank = marker.lastIndex - (match[1] ?? "").length;
    let start = text.lastIndexOf("\n", marker.lastIndex - 1) + 1;
    if (start <= blank) continue;
    let end = text.indexOf("\n```", start);
    if (end < 0) {
      // Nothing closes a fence from here on, unless the blank run itself is the body of this one.
      end = start - 1;
      start = text.lastIndexOf("\n", end - 1) + 1;
      if (start <= blank || !text.startsWith("```", end + 1)) break;
    }
    bodies.push(text.slice(start, end));
    marker.lastIndex = end + 4;
  }
  return bodies;
}

function decode(text: string): JsonValue | undefined {
  const decoded = decodeDocument(text);
  return decoded.ok ? decoded.value : undefined;
}

/** The same decode, keeping the decoder's own complaint: it belongs in the refusal text. */
function decodeDocument(text: string): { readonly ok: true; readonly value: JsonValue }
  | { readonly ok: false; readonly message: string } {
  try {
    return { ok: true, value: JSON.parse(text) as JsonValue };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

function lastFenceObject(text: string): JsonObject | undefined {
  const last = fenceBodies(text).at(-1);
  const value = last === undefined ? undefined : decode(last);
  return value !== undefined && isJsonObject(value) ? value : undefined;
}

/** The harvest-on-death accept rule: the LAST fence only (a broken one is declined), parsing to an
 * OBJECT that fits the node's schema; bare prose is never coerced. */
export function harvestOnDeath(text: string, schema?: ReplySchema): JsonObject | undefined {
  const accepted = lastFenceObject(text);
  return accepted !== undefined && replyIssues(schema, accepted).length === 0 ? accepted : undefined;
}

/** The harvest's declined answer: the fenced dict's issues when non-empty, on `harvestOnDeath`'s
 * exact accept rule. */
export function schemaFailedAnswer(text: string, schema?: ReplySchema): string[] | undefined {
  const value = lastFenceObject(text);
  if (value === undefined) return undefined;
  const issues = replyIssues(schema, value);
  return issues.length > 0 ? issues : undefined;
}

/** The answer-first mirror: the whole document must decode to an object, else the harvest-on-death
 * rule reads it; a U+FFFD means the file was repaired and is refused. */
export function harvestAnswerFile(text: string, schema?: ReplySchema): JsonObject | undefined {
  if (text.includes("\uFFFD")) return undefined;
  const whole = decode(text);
  const parsed = whole !== undefined && isJsonObject(whole) ? whole : harvestOnDeath(text);
  return parsed !== undefined && replyIssues(schema, parsed).length === 0 ? parsed : undefined;
}

/** The LAST top-level `{...}` json accepts; scanning resumes at an accepted object's end, so a
 * parent swallows its children, and an undecodable candidate is skipped. */
function lastBalancedObject(text: string): JsonObject | undefined {
  let last: JsonObject | undefined;
  const ends = new Map<number, number | undefined>();
  for (let i = text.indexOf("{"); i >= 0;) {
    if (!ends.has(i)) matchBraces(text, i, ends);
    const end = ends.get(i);
    const value = end === undefined ? undefined : decode(text.slice(i, end));
    if (value !== undefined && isJsonObject(value)) {
      last = value;
      i = text.indexOf("{", end);
    } else i = text.indexOf("{", i + 1);
  }
  return last;
}

/** Walks from the `{` at `at` to its match and records every brace's end in `ends`; it stops at a
 * raw control character in a string or a `\` outside one, or escaped json costs the square. */
function matchBraces(text: string, at: number, ends: Map<number, number | undefined>): void {
  const open: number[] = [];
  let inString = false;
  for (let i = at; i < text.length; i += 1) {
    const char = text[i] as string;
    if (inString) {
      if (char < " ") return;
      if (char === "\\") i += 1;
      else if (char === '"') inString = false;
    } else if (char === "\\") return;
    else if (char === '"') inString = true;
    else if (char === "{") {
      open.push(i);
      ends.set(i, undefined);
    } else if (char === "}") {
      ends.set(open.pop() as number, i + 1);
      if (open.length === 0) return;
    }
  }
}

/** True when the call leaked as text: opens with a tag, carries two or more DISTINCT tags of the
 *  closed set, or matches the open-tag search — and holds no fence that still parses. */
export function toolCallAsText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === "") return false;
  // Only a reply whose LAST fence is broken can be a leaked call.
  const last = fenceBodies(trimmed).at(-1);
  if (last !== undefined && decode(last) !== undefined) return false;
  const tags = [openTag("invoke name="), openTag("function name="), openTag("parameter name="),
    "<" + "/invoke>", "<" + "/function>"];
  if (tags.some((tag) => trimmed.startsWith(tag))) return true;
  if (new Set(tags.filter((tag) => trimmed.includes(tag))).size >= 2) return true;
  return new RegExp(`(?<![/A-Za-z0-9_-])${openTag("(?:invoke|function|parameter)[^>]*name=")}`, "iu")
    .test(trimmed);
}

const openTag = (tag: string): string => `<${tag}`;

/** The clean-end harvest law: every fence is tried LAST first and an all-broken reply is refused
 * with the FIRST fence's complaint; with no fence parsing the scan runs over the WHOLE text. */
export function extractJson(text: string): Extracted {
  let error = NO_FENCE_ERROR;
  const bodies = fenceBodies(text);
  for (let index = bodies.length - 1; index >= 0; index -= 1) {
    const decoded = decodeDocument(bodies[index] ?? "");
    if (decoded.ok) return { kind: "answer", value: decoded.value };
    error = `last json fence failed to parse: ${decoded.message}`;
  }
  if (toolCallAsText(text)) return { kind: "refused", error: TOOL_CALL_AS_TEXT_ERROR };
  const trimmed = text.trim();
  if (trimmed === "") return { kind: "refused", error };
  if (bodies.length === 0) {
    const whole = decodeDocument(trimmed);
    if (whole.ok) return { kind: "answer", value: whole.value };
    if (oversized(text)) return { kind: "answer", value: { result: trimmed } };
    return { kind: "answer", value: lastBalancedObject(text) ?? { result: trimmed } };
  }
  if (oversized(text)) {
    return {
      kind: "refused",
      error: `${error}; fallback scan skipped: ${Buffer.byteLength(text, "utf8")} bytes > `
        + `HARVEST_SCAN_MAX_BYTES=${String(HARVEST_SCAN_MAX_BYTES)}`,
    };
  }
  const object = lastBalancedObject(text);
  return object === undefined ? { kind: "refused", error } : { kind: "answer", value: object };
}

function oversized(text: string): boolean {
  return Buffer.byteLength(text, "utf8") > HARVEST_SCAN_MAX_BYTES;
}

/** The declared steps: a `## Remaining` heading at any `#` depth whose `-`/`*` bullets run until
 *  the next heading or fence; an empty bullet is dropped, honest absence is the empty list. */
function remainingSteps(capture: string): readonly JsonValue[] {
  const lines = capture.split("\n");
  const heading = lines.findIndex((line) => /^\s*#{1,6}\s*Remaining\s*:?\s*$/iu.test(line));
  if (heading < 0) return [];
  const steps: string[] = [];
  for (const raw of lines.slice(heading + 1)) {
    const line = raw.trim();
    if (line === "") continue;
    // The next heading or the next fence ends the declared block; anything before it still counts.
    if (line.startsWith("#") || line.startsWith("```")) break;
    const bullet = /^[-*]\s+(.*)$/u.exec(line);
    const step = bullet?.[1]?.trim() ?? "";
    if (step !== "") steps.push(step);
  }
  return steps;
}

/** The capture's declared steps, then the adopted answer file's steps the capture did not name. */
function declaredTail(capture: string, answerFile?: string): readonly JsonValue[] {
  const steps = remainingSteps(capture);
  if (answerFile === undefined) return steps;
  return [...steps, ...remainingSteps(answerFile).filter((step) => !steps.includes(step))];
}

/** The status the ANSWER declared over the tail its CAPTURE declared; a falsy declaration is `null`
 *  at the writer, so the release law reads `""` as blocking on a record from disk. */
export function harvestStamp(
  answer: JsonValue,
  capture: string,
  answerFile?: string,
): { harvest: Harvest; remaining: readonly JsonValue[] } {
  const declared = isJsonObject(answer) ? answer["status"] : undefined;
  return {
    harvest: { declaredStatus: typeof declared === "string" && declared !== "" ? declared : null },
    remaining: declaredTail(capture, answerFile),
  };
}

/** Why an answer does not fit the node's schema, in the words the correction prompt sends; the
 *  keywords are the ones the door admits. */
export function replyIssues(schema: ReplySchema | undefined, answer: JsonValue): string[] {
  if (schema === undefined || Object.keys(schema).length === 0) return [];
  const errs: string[] = [];
  check(answer, schema as unknown as JsonObject, "$");
  return errs;

  function check(value: JsonValue, s: JsonValue, path: string): void {
    if (!isJsonObject(s)) return;
    const t = s["type"];
    if (t === "object" && !isJsonObject(value)) errs.push(`${path}: expected object, got ${fmtVal(value)}`);
    else if (t === "array" && !Array.isArray(value)) errs.push(`${path}: expected array, got ${fmtVal(value)}`);
    else if (t === "string" && typeof value !== "string") errs.push(`${path}: expected string, got ${fmtVal(value)}`);
    else if (t === "boolean" && typeof value !== "boolean") errs.push(`${path}: expected boolean, got ${fmtVal(value)}`);
    else if ((t === "number" || t === "integer") && !numberOk(value, t === "integer"))
      errs.push(`${path}: expected number, got ${fmtVal(value)}`);

    const en = s["enum"];
    if (Array.isArray(en) && en.length > 0 && enumDomain(value, en) && !en.some((member) => JSON.stringify(value) === JSON.stringify(member)))
      errs.push(`${path}: not an allowed value (got ${fmtVal(value)}; allowed: ${en.map((member) => pyRepr(member)).join(", ")})`);

    const list = Array.isArray(value) ? value : undefined;
    const minItems = s["minItems"];
    if (t === "array" && list !== undefined && isCount(minItems) && list.length < minItems)
      errs.push(`${path}: expected at least ${String(minItems)} item(s), got ${fmtVal(value)}`);
    const maxItems = s["maxItems"];
    if (t === "array" && list !== undefined && isCount(maxItems) && list.length > maxItems)
      errs.push(`${path}: expected at most ${String(maxItems)} item(s), got ${fmtVal(value)}`);
    const minLength = s["minLength"];
    if (t === "string" && typeof value === "string" && isCount(minLength) && value.trim().length < minLength)
      errs.push(`${path}: expected at least ${String(minLength)} non-blank char(s), `
        + `got ${String(value.trim().length)}: ${fmtVal(value)}`);

    if (isJsonObject(value)) {
      const props = isJsonObject(s["properties"]) ? s["properties"] : undefined;
      const required = s["required"];
      if (Array.isArray(required)) {
        for (const key of required) {
          if (typeof key !== "string" || key in value) continue;
          if (props !== undefined && unreadableSchema(props[key]))
            errs.push(`${path}.properties.${key}: ${PROPERTY_SCHEMA_MSG}`);
          const hint = renameHint(key, value, s);
          errs.push(`${path}: missing required '${key}'${hint === "" ? ` (the object has ${fmtVal(value)})` : hint}`);
        }
      }
      if (props !== undefined) {
        for (const [key, sub] of Object.entries(props)) {
          if (!(key in value)) continue;
          if (unreadableSchema(sub)) {
            errs.push(`${path}.properties.${key}: ${PROPERTY_SCHEMA_MSG}`);
            continue;
          }
          check(value[key] as JsonValue, sub, `${path}.${key}`);
        }
      }
    }
    if (list !== undefined && isJsonObject(s) && s["items"] !== undefined) {
      list.forEach((item, index) => { check(item, s["items"] as JsonValue, `${path}[${String(index)}]`); });
    }
  }
}

/** Forgiving type predicates: bool is never a number, `integer` accepts an integral value. */
function numberOk(value: JsonValue, integral: boolean): boolean {
  if (typeof value !== "number" || typeof value === "boolean") return false;
  return !(integral && !Number.isInteger(value));
}

function unreadableSchema(prop: JsonValue | undefined): boolean {
  return truthy(prop) && !isJsonObject(prop);
}

/** The type guard `renameHint` puts on a candidate, not the full wire type law; an unreadable
 *  fragment fails it. */
function valueFits(value: JsonValue, prop: JsonValue): boolean {
  if (unreadableSchema(prop)) return false;
  if (!isJsonObject(prop)) return true;
  const t = prop["type"];
  if (t === "object") return isJsonObject(value);
  if (t === "array") return Array.isArray(value);
  if (t === "string") return typeof value === "string";
  if (t === "boolean") return typeof value === "boolean";
  if (t === "number" || t === "integer") return numberOk(value, t === "integer");
  return true;
}

/** The enum law only inside a closed domain the door admits; a mixed or malformed enum is ignored. */
function enumDomain(value: JsonValue, members: readonly JsonValue[]): boolean {
  if (typeof value === "string") return members.every((member) => typeof member === "string");
  if (typeof value === "boolean") return members.every((member) => typeof member === "boolean");
  const integralValue = typeof value === "number" && Number.isInteger(value);
  return integralValue && members.every((member) => typeof member === "number" && Number.isInteger(member));
}

/** A `minItems`-style bound: a real non-negative integer, and never a Python bool wearing one. */
function isCount(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** A dict shows its first eight keys, a list its first three plus a count, a scalar its `repr` at 80 chars. */
function fmtVal(value: JsonValue): string {
  if (isJsonObject(value)) {
    const keys = Object.keys(value);
    const head = keys.slice(0, 8);
    const more = keys.length > head.length ? ", ..." : "";
    const shape = `{${head.map((key) => pyRepr(key)).join(", ")}${more}}`;
    return keys.length > head.length ? `${shape} (only ${String(keys.length)} keys)` : shape;
  }
  if (Array.isArray(value)) {
    const head = value.slice(0, 3);
    const more = value.length > 3 ? ", ..." : "";
    return `[${head.map((item) => fmtVal(item)).join(", ")}${more}] (${String(value.length)} items)`;
  }
  const text = pyRepr(value);
  return text.length <= 80 ? text : `${text.slice(0, 77)}...`;
}

/** Names the rename when a missing key has one unnamed sibling that would have fitted; a candidate
 *  that would fail the type check is never recommended. */
function renameHint(missing: string, value: JsonObject, s: JsonObject): string {
  const props = isJsonObject(s["properties"]) ? s["properties"] : {};
  const extra = Object.keys(value).filter((key) => !(key in props));
  if (extra.length === 0) return "";
  const prop: JsonValue = props[missing] ?? null;
  let hit: string | undefined = closest(missing, extra);
  if (hit === undefined && missing.length <= 2) {
    const typed = extra.filter((key) => valueFits(value[key] as JsonValue, prop));
    if (typed.length === 1) hit = typed[0];
  }
  if (hit === undefined && missing.length >= 3) {
    const contained = extra.filter((key) => key.includes(missing));
    if (contained.length > 0)
      hit = contained.reduce((best, key) => (key.length < best.length ? key : best), contained[0] as string);
  }
  if (hit === undefined || !valueFits(value[hit] as JsonValue, prop)) return "";
  return ` (you wrote '${hit}'? the schema needs '${missing}')`;
}
