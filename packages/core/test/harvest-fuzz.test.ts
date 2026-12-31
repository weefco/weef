// F10: the answer harvest fuzzed — totality, conservatism, the closed refusal set and the scan
// budget, with a deep differential tier against the reference under `GAUNTLET_DEEP=1`.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  HARVEST_SCAN_MAX_BYTES, NO_FENCE_ERROR, answerFence, extractJson,
  harvestAnswerFile, harvestOnDeath, schemaFailedAnswer, type Extracted,
} from "../src/engine/answer.ts";
import type { JsonObject, JsonValue, ReplySchema } from "../src/grammar/types.ts";
import { canonical, rng, shrinkDoc, type Rng } from "./support/gen.ts";
import { referenceExport } from "../../../parity/reference.ts";

const SEED = Number(process.env["GAUNTLET_SEED"] ?? "20261124") >>> 0;
const DEEP = process.env["GAUNTLET_DEEP"] === "1";
const CASES = Number(process.env["GAUNTLET_CASES"] ?? (DEEP ? "50000" : "2000"));
const REPO = fileURLToPath(new URL("../../..", import.meta.url));

/** The node schema the death-with-schema bar judges by. */
const DEATH_SCHEMA: ReplySchema = { type: "object", required: ["n"], properties: { n: { type: "string" } } };

/** One schema per case; `null` is the untyped node, the harvest with no schema at all. */
const SCHEMAS: readonly (ReplySchema | null)[] = [
  DEATH_SCHEMA,
  null,
  { type: "object", required: ["n"], properties: { n: { type: "string", minLength: 3 } } },
  { type: "object", required: ["n", "list"], properties: {
    n: { type: "string", enum: ["one", "two"] },
    list: { type: "array", minItems: 2, items: { type: "string" } } } },
  { enum: ["yes", "no"] },
  { type: "array", minItems: 1, items: { type: "object", required: ["n"], properties: { n: {} } } },
];

// Split so this file cannot mistake its own pool for a tool call.
const INVOKE = "<" + "invoke name=\"bash\">";
const PARAM = "<" + "parameter name=\"command\">";
const CLOSE = "<" + "/invoke>";

/** The typed tool-call refusal, spelled here so the file pins the closed set of refusal texts. */
const TOOL_CALL_REFUSAL = "reply is a serialized tool call rendered as text "
  + "(tool-call-as-text; typed malformed turn; not harvestable)";

/** The pool: every shape the harvest law has an opinion about, as reply fragments. */
const TOKEN_SHAPES: readonly (readonly [text: string, weight?: number])[] = [
  ["Sure — the answer:\n"], ["Done.\n"], ["\r\nworking\r\n"], ["   \n\t \n"],
  ["𝔲𝔫𝔦 𝔠𝔬𝔡𝔢 🤯 astral —\n"], ["brace { and backtick ` inside prose\n"],
  ["{\"n\": \"b\", \"ok\": true}\n"], ["[1, 2]\n"], ["\"just a string\""],
  ["{\"s\": \"a } b `c` \\\"d\\\" e\", \"n\": 1}"], ["{\"a\": {\"b\": [1, {\"c\": 2}]}}"],
  ["```json\n{\"n\": \"one\"}\n```\n"], ["```json\n\n{\"n\": \"spaced\"}\n\n```\n"],
  ["```json\n{\"n\": \"bad\",}\n```\n"], ["```text\nplain body\n```\n"],
  ["```json\n{\"unterminated\": true\n"], ["```\n"],
  ["```json\n```json\n{\"nested\": 1}\n```\n```\n"],
  ["```json\n[1, 2]\n```\n"], ["```json\nnot json at all\n```\n"],
  ["prose {\"n\": 1} more prose {\"n\": 2} tail\n"], ["{ oops then {\"n\": \"later\"}"],
  // A brace walk that never enters a string reads these as unbalanced and answers the fallback.
  ['note {"a": "{"} tail\n'], ['note {"a": "}"} tail\n'], ['x {"a": "{ }", "b": 2} y {"c": 3}\n'],
  // With markup present and no parseable fence the gate declines as a tool call, not an answer.
  [`\`\`\`json\n{"a": }\n\`\`\`\nprose ${INVOKE} {"n": "x"}\n`],
  [`${INVOKE}\n${PARAM}ls ${CLOSE}\n`], [`${PARAM}x ${CLOSE}\n`],
  ["The invoke and parameter words alone are prose.\n"],
  ["Nothing here fits a shape; the text is the answer.\n"], [""],
];

/** The sampling pool, each shape repeated by its weight. */
const POOL: readonly string[] = (() => {
  const out: string[] = [];
  for (const [text, weight] of TOKEN_SHAPES)
    for (let at = 0, copies = weight ?? 1; at < copies; at += 1) out.push(text);
  return out;
})();

function genAnswer(r: Rng): JsonValue {
  switch (r.int(6)) {
    case 0: return { n: "b", ok: true };
    case 1: return { n: "𝔞𝔟 🤯", list: [1, 2, null, false], deep: { x: [{ y: "}" }, { z: "[" }] } };
    case 2: return { "k,\\\"e\"": [String(r.int(1000)), "\n\t`}`"], "排序": "ok" };
    case 3: return [r.int(10), "s", { n: 1 }];
    case 4: return { result: "no structure fits" };
    default: return {};
  }
}

function genReply(r: Rng): string {
  const count = r.int(6) + 1;
  let text = "";
  for (let at = 0; at < count; at += 1) text += r.pick(POOL);
  return text;
}

/** A refusal reason must come from the closed set of texts the harvest may carry. */
function assertRefusalClosed(error: string, note: string): void {
  const closed = error === NO_FENCE_ERROR || error === TOOL_CALL_REFUSAL
    || error.startsWith("last json fence failed to parse: ")
    || error.includes("fallback scan skipped: ");
  assert.ok(closed, `${note}: refused with an unclosed reason: ${error}`);
}

/** Pure in the index, so the reference batch picks the same schema. */
const schemaFor = (index: number): ReplySchema | undefined =>
  SCHEMAS[index % SCHEMAS.length] ?? undefined;

/** The scan's answer when the reply took the scan path, including the `{result: text}` fallback;
 *  `undefined` on any other path (a fence, a whole-document decode, or a refusal). */
function proseScanResult(text: string, clean: Extracted): JsonObject | undefined {
  if (clean.kind !== "answer" || text.includes("```json")) return undefined;
  try {
    JSON.parse(text.trim());
    return undefined;
  } catch {
    return clean.value as JsonObject;
  }
}

function fuzzCase(seed: number, index: number): void {
  const r = rng(seed);
  const text = genReply(r);
  const note = `seed ${String(seed)} case ${String(index)}`;
  const schema = schemaFor(index);
  const clean = extractJson(text);
  const death = harvestOnDeath(text, schema);
  const deathBare = harvestOnDeath(text);
  const declined = schemaFailedAnswer(text, schema);
  const mirrored = harvestAnswerFile(text, schema);
  const scanned = proseScanResult(text, clean);

  // I7 totality: the calls return typed results or throw and fail this case with its seed.
  assert.ok(death === undefined || typeof death === "object", `${note}: a death harvest of non-object shape`);
  assert.ok(deathBare === undefined || typeof deathBare === "object", `${note}: a bare death harvest of non-object shape`);
  assert.ok(mirrored === undefined || typeof mirrored === "object", `${note}: an answer-file harvest of non-object shape`);
  assert.ok(scanned === undefined || typeof scanned === "object", `${note}: the scan returned a non-object`);

  // I7 conservatism: a bare death harvest must be the clean law's own answer, byte for byte.
  if (deathBare !== undefined) {
    assert.ok(clean.kind === "answer" && canonical(clean.value) === canonical(deathBare),
      `${note}: a death harvest the clean law never found: ${JSON.stringify(deathBare)}`);
  }

  // The two death-side halves agree on the same schema: never both harvested and declined.
  if (death !== undefined) assert.ok(declined === undefined, `${note}: harvested and declined at once`);
  if (declined !== undefined) {
    assert.ok(death === undefined, `${note}: harvested and declined at once`);
    assert.ok(declined.length > 0, `${note}: declined with no issues`);
  }

  if (clean.kind === "refused") assertRefusalClosed(clean.error, note);

  // The answer-file mirror's answer must also be one the clean path found.
  if (mirrored !== undefined) {
    assert.ok(clean.kind === "answer", `${note}: the file mirror answered where the clean law refused`);
  }

  const answer = genAnswer(r);
  const fenced = extractJson(answerFence(answer));
  assert.ok(fenced.kind === "answer" && canonical(fenced.value) === canonical(answer),
    `${note}: a fenced answer did not harvest back: ${JSON.stringify(answer)} -> ${JSON.stringify(fenced)}`);

  const wrapped = `Sure — here it is:\n\n${answerFence(answer)}\n\nThat covers it.`;
  const wrappedOut = extractJson(wrapped);
  assert.ok(wrappedOut.kind === "answer" && canonical(wrappedOut.value) === canonical(answer),
    `${note}: prose around the fence changed the answer: ${JSON.stringify(wrappedOut)}`);

  // A tool call rendered as text is refused with the typed error, never promoted.
  const markup = `${INVOKE}\n${PARAM}ls ${CLOSE}\n{"broken": ,}`;
  const asText = extractJson(markup);
  assert.ok(asText.kind === "refused" && asText.error === TOOL_CALL_REFUSAL,
    `${note}: a serialized tool call was not typed as one: ${JSON.stringify(asText)}`);
}

/** The scan limit under load: 256 KiB stays within a few frame times, in and above the limit. */
function scanLimitBudget(): void {
  const chunk = "y".repeat(4096);
  for (const [words, text] of [
    ["just under the limit", chunk.repeat(63) + " {\"n\": \"b\"}\n"],
    ["of braces that never close", "{ oops\n".repeat(37_000)],
    ["of a tool call begun over and over", '{"tool": "bash",\n'.repeat(15_000)],
    ["of escaped json", '{\\"a\\": 1} '.repeat(21_000)],
    ["of a fence and then only newlines", "```json" + "\n".repeat(250_000)],
    ["just over the limit", chunk.repeat(64) + "x {\"n\": \"b\"}\n"],
    ["just over with a broken fence", chunk.repeat(64) + "x ```json\n{\"n\": },\n```\n"],
  ] as const) {
    const started = Date.now();
    const out: Extracted = extractJson(text);
    const ms = Date.now() - started;
    // 250 ms on a 256 KiB reply still refuses anything quadratic — a candidate-count walk of that
    // text is seconds, not milliseconds.
    assert.ok(ms < 250, `harvest scan ${words} took ${String(ms)} ms`);
    if (out.kind === "refused") assertRefusalClosed(out.error, `scan-limit ${words}`);
    if (words.startsWith("just over") && out.kind === "answer") {
      const value = out.value as JsonObject;
      assert.ok(typeof value["result"] === "string" || value["n"] !== undefined,
        `harvest ${words}: an oversized answer of an unexpected shape`);
    }
  }
}

test(`F10 harvest fuzz: ${String(CASES)} seeded replies, seed ${String(SEED)}`, () => {
  for (let at = 0; at < CASES; at += 1) fuzzCase((SEED + at * 7919) >>> 0, at);
  scanLimitBudget();
});

// Of two top-level objects in the prose the trailing one wins, pinned here at a fixed input.

test("F10 prose tolerance answers the last object in the text", () => {
  const out = extractJson("prose {\"n\": 1} more prose {\"n\": 2} tail\n");
  assert.equal(out.kind, "answer", `prose around an object was refused: ${JSON.stringify(out)}`);
  assert.deepStrictEqual(out.kind === "answer" ? out.value : null, { n: 2 },
    "prose carrying two objects answers the trailing one, not the leading one");
});

// One Python process answers the batch; any divergence is shrunk to the smallest splitting reply.

type RefVerdict = {
  readonly clean: { readonly kind: string; readonly value?: JsonValue; readonly error?: string;
    readonly reason?: string; readonly result_len?: number };
  readonly death: JsonObject | null;
  readonly death_schema: JsonObject | null;
};

function pinWeef(out: Extracted, text: string): RefVerdict["clean"] {
  if (out.kind === "answer") {
    if (Buffer.byteLength(text, "utf8") > HARVEST_SCAN_MAX_BYTES
      && typeof out.value === "object" && out.value !== null && !Array.isArray(out.value)
      && Object.keys(out.value).length === 1 && typeof (out.value as JsonObject)["result"] === "string")
      return { kind: "answer", result_len: ((out.value as JsonObject)["result"] as string).length };
    return { kind: "answer", value: out.value };
  }
  if (out.error === NO_FENCE_ERROR || out.error === TOOL_CALL_REFUSAL) return { kind: "refused", error: out.error };
  // The skip guard is more specific than the decode failure it also carries, and the generator
  // orders the two the same way.
  if (out.error.includes("fallback scan skipped")) return { kind: "refused", reason: "scan-skipped" };
  if (out.error.startsWith("last json fence failed to parse: ")) return { kind: "refused", reason: "decode-failed" };
  return { kind: "refused", reason: "other" };
}

const ref = referenceExport();
/** The deep leg needs python3 on the PATH and a reference export. */
const hasPython = spawnSync("python3", ["-c", "raise SystemExit(0)"], { encoding: "utf8" }).status === 0;
const deepWhy = !DEEP ? "deep tier only: set GAUNTLET_DEEP=1"
  : !hasPython ? "no python3 on the PATH: the reference oracle needs it"
  : ref === "" || !existsSync(join(ref, "wf.py")) ? "no reference export: export WEEF_REF" : false;
test(`F10 harvest fuzz against the reference: ${String(CASES)} replies`, { skip: deepWhy }, () => {
  const texts: string[] = [];
  for (let at = 0; at < CASES; at += 1) texts.push(genReply(rng((SEED + at * 7919) >>> 0)));
  const script = join(REPO, "parity", "gen", "harvest_oracle.py");
  const verdicts: RefVerdict[] = [];
  const BATCH = 2000;
  for (let from = 0; from < texts.length; from += BATCH) {
    const batch = texts.slice(from, from + BATCH);
    const ran = spawnSync("python3", ["-s", "-B", script], {
      cwd: REPO,
      // `schema` travels with the text so the reference judges the same node schema; `null` is the
      // untyped node.
      input: batch.map((text, offset) => JSON.stringify(
        { text, schema: schemaFor(from + offset) ?? null })).join("\n"),
      encoding: "utf8", env: { ...process.env, WEEF_REF: ref }, timeout: 100_000,
    });
    assert.equal(ran.status, 0, `the reference oracle died: ${ran.stderr.slice(0, 400)}`);
    const lines = ran.stdout.split("\n").filter((line) => line !== "");
    assert.equal(lines.length, batch.length, "one verdict per case, or the batch is misaligned");
    for (const line of lines) verdicts.push(JSON.parse(line) as RefVerdict);
  }
  const divergences: string[] = [];
  for (let at = 0; at < texts.length && divergences.length < 3; at += 1) {
    const text = texts[at] as string;
    const want = verdicts[at] as RefVerdict;
    const got = {
      clean: pinWeef(extractJson(text), text),
      death: harvestOnDeath(text) ?? null,
      death_schema: harvestOnDeath(text, schemaFor(at)) ?? null,
    };
    if (JSON.stringify(got) === JSON.stringify(want)) continue;
    const small = shrinkDoc({ text } as unknown as JsonObject,
      (d) => {
        const t = String((d as JsonObject)["text"] ?? "");
        return JSON.stringify({
          clean: pinWeef(extractJson(t), t),
          death: harvestOnDeath(t) ?? null,
          death_schema: harvestOnDeath(t, schemaFor(at)) ?? null,
        }) !== JSON.stringify(want);
      }).doc;
    divergences.push(`case ${String(at)}: want ${JSON.stringify(want)} got ${JSON.stringify(got)} `
      + `shrunk ${JSON.stringify((small as JsonObject)["text"] ?? "")}`);
  }
  assert.deepEqual(divergences, [], "weef's harvest diverged from the pinned reference");
});
