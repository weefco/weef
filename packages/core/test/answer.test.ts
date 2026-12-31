// Differential test of the answer law against the recorded cases in `fixtures/harvest-cases.json`;
// decode-failure and scan-skip texts quote the reference's prose rather than a byte.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  agentPrompt, extractJson, harvestAnswerFile, harvestOnDeath,
  replyIssues, schemaFailedAnswer, workDirFromPrompt, HARVEST_SCAN_MAX_BYTES,
} from "../src/engine/answer.ts";
// A namespace import keeps a base without `SCHEMA_PROMPT_CAP` from failing at link time and makes
// the parity assertion answer `undefined` for the fact instead.
import * as answerLaw from "../src/engine/answer.ts";
import { agentLaunchOf } from "../src/engine/route.ts";
import type { JsonValue, ReplySchema } from "../src/grammar/types.ts";

/** The schema the recorded `death_schema` cases are judged by. */
const DEATH_SCHEMA: ReplySchema = { type: "object", required: ["n"], properties: { n: { type: "string" } } };

type Expect =
  | { readonly kind: "answer"; readonly value?: JsonValue; readonly result_len?: number }
  | { readonly kind: "refused"; readonly error?: string; readonly reason?: string };

type Case = {
  readonly name: string;
  readonly text?: string;
  readonly pad?: { readonly chunk: string; readonly times: number; readonly tail: string };
  readonly clean: Expect;
  readonly death: JsonValue | null;
  readonly death_schema: JsonValue | null;
  readonly answer_file: JsonValue | null;
};

/** `issues` is the reference validator's list; `raises` is an exception it died with; `decided` and
 *  `why` are weef's verdict where the reference could not answer. */
type ShapeCase = {
  readonly name: string;
  readonly schema: JsonValue | null;
  readonly answer: JsonValue;
  readonly issues?: readonly string[];
  readonly raises?: string;
  readonly decided?: readonly string[];
  readonly why?: string;
};

/** One schema with the reference's prompt-shape decision (`kind: shape`) or contract text. */
type PromptCase = {
  readonly kind: "shape" | "contract";
  readonly name: string;
  readonly schema: JsonValue;
  readonly len?: number;
  readonly slimmed?: boolean;
  readonly note?: string;
  readonly text?: string;
};

const fixtures = JSON.parse(
  readFileSync(fileURLToPath(new URL("./fixtures/harvest-cases.json", import.meta.url)), "utf8"),
) as {
  readonly scan_max_bytes: number;
  readonly prompt_cap: number;
  readonly cases: readonly Case[];
  readonly validate: readonly ShapeCase[];
  readonly prompt: readonly PromptCase[];
};

const textOf = (fixture: Case): string =>
  fixture.text ?? `${String(fixture.pad?.chunk ?? "")?.repeat(fixture.pad?.times ?? 0)}${String(fixture.pad?.tail ?? "")}`;

test(`harvest parity: ${String(fixtures.cases.length)} cases against the pinned reference law`, () => {
  assert.strictEqual(fixtures.scan_max_bytes, HARVEST_SCAN_MAX_BYTES,
    "the scan-cost cap weef holds is not the one the pinned reference ran with");
  assert.strictEqual(fixtures.prompt_cap, answerLaw.SCHEMA_PROMPT_CAP,
    "the shape-note width weef holds is not the one the reference notes were decided at");
});

for (const fixture of fixtures.cases) {
  test(`harvest parity: ${fixture.name}`, () => {
    const text = textOf(fixture);

    const extracted = extractJson(text);
    const want = fixture.clean;
    if (want.kind === "answer") {
      assert.strictEqual(extracted.kind, "answer", `want an answer, got ${extracted.kind}`);
      const value = extracted.kind === "answer" ? extracted.value : undefined;
      if (want.result_len === undefined) {
        assert.deepStrictEqual(value, want.value);
      } else {
        // The oversized fallback IS the whole reply, so the case records its length.
        assert.ok(typeof value === "object" && value !== null && !Array.isArray(value));
        const result = (value as { readonly result?: unknown }).result;
        assert.strictEqual(typeof result === "string" ? result.length : -1, want.result_len,
          "the unstructured fallback is not the whole trimmed reply");
      }
    } else if (want.reason === "scan-skipped") {
      assert.ok(extracted.kind === "refused", "an oversized reply with no decodable fence is refused");
      assert.ok(extracted.error.startsWith("last json fence failed to parse: "),
        `a broken fence must be named before the skip: ${extracted.error}`);
      assert.ok(extracted.error.endsWith(`; fallback scan skipped: `
          + `${String(Buffer.byteLength(text, "utf8"))} bytes > HARVEST_SCAN_MAX_BYTES=`
          + `${String(HARVEST_SCAN_MAX_BYTES)}`),
        `the refusal must name the limit it hit: ${extracted.error}`);
    } else {
      assert.strictEqual(extracted.kind, "refused", `want a refusal, got ${extracted.kind}`);
      assert.ok(extracted.kind === "refused");
      if (want.reason === "decode-failed") {
        assert.ok(extracted.error.startsWith("last json fence failed to parse: "), extracted.error);
      } else {
        assert.strictEqual(extracted.error, want.error ?? extracted.error);
      }
    }

    // With a schema the death bar declines a fenced dict that fails `validate`, so a death never
    // salvages what the node itself would refuse.
    assert.deepStrictEqual(harvestOnDeath(text) ?? null, fixture.death);
    assert.deepStrictEqual(harvestOnDeath(text, DEATH_SCHEMA) ?? null, fixture.death_schema);
    // A decline the plain bar did not take must be reportable with its issues: the rc!=0 classifier
    // types that death `answer_schema_invalid` and needs the reasons to print.
    if (fixture.death !== null && fixture.death_schema === null) {
      assert.ok((schemaFailedAnswer(text, DEATH_SCHEMA) ?? []).length > 0, "decline unreported");
    } else {
      assert.equal(schemaFailedAnswer(text, DEATH_SCHEMA), undefined);
    }
    assert.deepStrictEqual(harvestAnswerFile(text) ?? null, fixture.answer_file);
  });
}

// `replyIssues`'s strings are the child's re-ask, pinned byte for byte; an empty or heterogeneous
// enum, a floor that is not a non-negative int, and a floor on an untyped value are ignored.

for (const fixture of fixtures.validate) {
  test(`answer shape parity: ${fixture.name}`, () => {
    const want = fixture.decided ?? fixture.issues;
    if (want === undefined) throw new Error(`${fixture.name} records neither a verdict nor a decision`);
    if (fixture.decided !== undefined) {
      // A decided case records what the reference did instead, and why.
      assert.ok(fixture.raises !== undefined || fixture.issues !== undefined,
        `a decided case must record what the reference did instead: ${fixture.name}`);
      assert.ok(fixture.why !== undefined, `a decided case must say why it diverges: ${fixture.name}`);
    }
    assert.deepStrictEqual(
      replyIssues((fixture.schema ?? undefined) as ReplySchema | undefined, fixture.answer),
      [...want],
    );
  });
}

test("a rename is suggested for a missing true-or-false key only from a key that holds one", () => {
  const schema: ReplySchema = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };
  const hinted = (answer: JsonValue): boolean[] => replyIssues(schema, answer).map((issue) => issue.includes("(you wrote 'passed'? the schema needs 'ok')"));
  assert.deepEqual([hinted({ passed: true, why: "all green" }), hinted({ passed: "yes", why: "all green" })], [[true], [false]]);
});

// The shape note's bytes are the reference's: whole at 4000 chars, slimmed at 4001 to
// `{"required": [...], "properties": {k: null}}`.

// The note and the contract are pinned where the child reads them, in the assembled prompt; an
// empty recorded text means no block, not an empty one.
const SHAPE_HEADING = "## Required answer shape";

for (const fixture of fixtures.prompt) {
  test(`answer prompt parity: ${fixture.name}`, () => {
    const schema = fixture.schema as ReplySchema;
    const prompt = agentPrompt({ goal: "do the thing", workDir: "/run/x/work/a", runDir: "/run/x", schema });
    if (fixture.kind === "contract") {
      const contractText = fixture.text ?? "";
      assert.ok(contractText === "" ? !prompt.includes("Reply with ONLY") : prompt.includes(contractText),
        `the prompt does not carry the reference's contract text: ${fixture.name}`);
      return;
    }
    const compact = Object.keys(schema).length === 0 ? "" : JSON.stringify(schema);
    assert.strictEqual(compact.length, fixture.len,
      "the case drifted off the length it pins, so it no longer sits on the cap");
    const note = fixture.note ?? "";
    assert.ok(note === "" ? !prompt.includes(SHAPE_HEADING) : prompt.includes(note),
      "the shape note must be the reference's bytes — whole inside the cap, the null-object fallback past it");
    assert.equal(prompt.split(SHAPE_HEADING).length - 1, note === "" ? 0 : 1,
      `the prompt holds the shape block once, or not at all: ${fixture.name}`);
  });
}

// A missing or empty section adds nothing to the prompt, not even a separator.

for (const [context, inputs] of [
  [undefined, undefined], ["", undefined], [undefined, ""], ["", ""],
  ["ctx", undefined], [undefined, "## Inputs\n\nx"], ["ctx", "## Inputs\n\nx"],
] as const) {
  test(`agent prompt: no block for a missing section (context=${String(context)}, inputs=${String(inputs)})`,
    () => {
      const prompt = agentPrompt({
        goal: "do the thing", workDir: "/run/x/work/a", runDir: "/run/x", schema: undefined,
        context, inputs,
      });
      assert.ok(!prompt.includes("\n\n\n\n"), `an empty section left a gap: ${JSON.stringify(prompt)}`);
      assert.ok(!prompt.includes("undefined"), `a missing section leaked its type: ${JSON.stringify(prompt)}`);
      assert.ok(prompt.startsWith("do the thing"), "the goal still opens the prompt");
      if (inputs !== undefined && inputs !== "") {
        assert.ok(prompt.includes("## Inputs"), "a section with text still rides the prompt");
      }
    });
}

// A step with `effects` gets the run-dir law, any other step with tools one line naming its dir,
// and a step with no tools nothing; `workDirFromPrompt` reads both forms back.

const WORK_DIR = "/run/x/work/a";
const RUN_DIR = "/run/x";

test("the note keeps the run-dir law only for a step with effects", () => {
  const prompt = agentPrompt({ goal: "do the thing", workDir: WORK_DIR, runDir: RUN_DIR, effects: true, tools: true });
  assert.ok(prompt.includes("write your artifact there first and append as you go"), prompt);
  assert.ok(prompt.includes("so write inside your working directory, or it did not happen"), prompt);
  assert.strictEqual(workDirFromPrompt(prompt), WORK_DIR);
});

test("a step without effects gets one line naming its dir, and still reads back", () => {
  const prompt = agentPrompt({ goal: "do the thing", workDir: WORK_DIR, runDir: RUN_DIR });
  assert.ok(prompt.includes(`Your working directory is ${WORK_DIR}. Files you need for yourself go there.`), prompt);
  assert.ok(!prompt.includes("proves a declared effect"), prompt);
  assert.ok(!prompt.includes("or it did not happen"), prompt);
  assert.strictEqual(workDirFromPrompt(prompt), WORK_DIR);
});

test("a step with no tools gets no note at all", () => {
  const prompt = agentPrompt({ goal: "do the thing", workDir: WORK_DIR, runDir: RUN_DIR, tools: false });
  assert.ok(!prompt.includes("working directory"), prompt);
  assert.strictEqual(workDirFromPrompt(prompt), undefined);
});

test("the work-dir read answers nothing for a prompt that carries no note", () => {
  assert.strictEqual(workDirFromPrompt("do the thing"), undefined);
});

test("the work-dir read takes the note weef appends, not a sentence quoted in the goal", () => {
  const line = "Your working directory is /repo/docs. Files you need for yourself go there.";
  const law = "Your working directory /repo/docs is durable; write your artifact there first and append as you go. "
    + "A file you create with a relative path lands inside it, and the workflow proves a declared effect by "
    + "reading it under the run directory /repo: a file named x here is proven as docs/x, so write inside your "
    + "working directory, or it did not happen.";
  const prompts: readonly string[] = [
    agentPrompt({ goal: `Review the docs. ${line} List what is wrong.`, workDir: WORK_DIR, runDir: RUN_DIR }),
    agentPrompt({ goal: `Review the docs. ${line} List what is wrong.`, workDir: WORK_DIR, runDir: RUN_DIR, effects: true }),
    agentPrompt({ goal: `Review the docs. ${line}`, workDir: WORK_DIR, runDir: RUN_DIR }),
    agentPrompt({ goal: `Review the docs. ${law} List what is wrong.`, workDir: WORK_DIR, runDir: RUN_DIR }),
    agentPrompt({ goal: "Review the docs.", context: `An earlier step said: ${line}`, workDir: WORK_DIR, runDir: RUN_DIR }),
    agentPrompt({ goal: "Review the docs.", inputs: `## Inputs\n\n${law}`, workDir: WORK_DIR, runDir: RUN_DIR, effects: true }),
  ];
  for (const prompt of prompts) {
    assert.strictEqual(workDirFromPrompt(prompt), WORK_DIR, prompt.slice(0, 400));
  }
});

test("the launch doors a step's shape into its note: effects keep the law, all else one line, read-only and single-call nothing", () => {
  const node = (extra: Record<string, unknown>): Parameters<typeof agentLaunchOf>[0] =>
    ({ id: "s", type: "agent", goal: "do the thing", ...extra }) as unknown as Parameters<typeof agentLaunchOf>[0];
  const spawn = { runDir: RUN_DIR, goal: "do the thing", workDir: WORK_DIR, inputs: "" };
  const seat = { provider: "faux", modelId: "wof" };
  const promptOf = (extra: Record<string, unknown>): string => agentLaunchOf(node(extra), spawn, seat).prompt;
  const effect = promptOf({ effects: [{ file: "w.txt" }] });
  const plain = promptOf({});
  const readOnly = promptOf({ read_only: true });
  const single = promptOf({ mode: "single_call" });
  assert.ok(effect.includes("proves a declared effect"), "a step with effects keeps the run-dir law");
  assert.ok(!effect.includes("Files you need for yourself go there"));
  assert.ok(plain.includes(`Your working directory is ${WORK_DIR}. Files you need for yourself go there.`));
  assert.ok(!plain.includes("proves a declared effect"), "a step without effects is not told the run-dir law");
  for (const prompt of [readOnly, single]) {
    assert.ok(!prompt.includes("working directory"), "a step with no tools is told nothing of its work dir");
    assert.strictEqual(workDirFromPrompt(prompt), undefined);
  }
  assert.strictEqual(workDirFromPrompt(plain), WORK_DIR);
  assert.strictEqual(workDirFromPrompt(effect), WORK_DIR);
});

// `workDirFromPrompt` reads the sentence `workDirNote` writes; a reword in the middle breaks the
// faux seat silently, so this test holds that only `answer.ts` carries it.

test("the durable work dir is read back in exactly one place", () => {
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  const here = relative(root, fileURLToPath(import.meta.url)).replaceAll("\\", "/");
  const marker = String.raw`working directory (?:is )?(\S+?)(?:\. Files you need for yourself go there\.| is durable;[^\n]*?or it did not happen\.)(?=\n\n|$)`;
  const carriers: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else {
        const rel = relative(root, path).replaceAll("\\", "/");
        if (rel !== here && readFileSync(path, "utf8").includes(marker)) carriers.push(rel);
      }
    }
  };
  for (const top of ["src", "test"]) walk(join(root, "packages", "core", top));
  assert.deepEqual(carriers.sort(), ["packages/core/src/engine/answer.ts"],
    `the note's prose is parsed in ${String(carriers.length)} file(s) (${carriers.join(", ") || "none"}); `
    + "one owner — workDirFromPrompt beside workDirNote in packages/core/src/engine/answer.ts — is the whole of the law");
});
