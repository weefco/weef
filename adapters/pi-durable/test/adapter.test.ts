// The adapter laws on output the real program printed against an OpenAI-compatible endpoint, and the models of one
// prompt for a provider of pi-ai that takes either of two key variables.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { adapterLaws, type CommandLines, type Recorded } from "@weefco/weef/laws";
import adapter from "../src/index.ts";
import { credentialVariable, modelsFor, ModelFailure, redactSecrets } from "../src/models.ts";

const text = (name: string): string => readFileSync(new URL(`./recorded/${name}.jsonl`, import.meta.url), "utf8");
const PROGRAM = join(import.meta.dirname, "../src/program.ts");

const RECORDED: readonly Recorded[] = [
  {
    name: "answer",
    stdout: text("answer"),
    session: "rec-answer",
    says: "The answer is 42.",
    end: "complete",
    replies: 1,
    results: 0,
    used: { input: 100, all: 110 },
  },
  {
    name: "tool",
    stdout: text("tool"),
    session: "rec-tool",
    says: '{"n":2}',
    end: "complete",
    replies: 2,
    results: 1,
    used: { input: 200, all: 220 },
  },
  {
    name: "session",
    stdout: text("session"),
    session: "rec-session",
    says: "The second answer.",
    end: "complete",
    replies: 1,
    results: 0,
    used: { input: 200, all: 220 },
  },
  {
    name: "turn-limit",
    stdout: text("turn-limit"),
    session: "rec-turn-limit",
    end: { kind: "turn-limit", turns: 1 },
    replies: 1,
    results: 1,
    used: { input: 100, all: 110 },
  },
  {
    name: "503",
    stdout: text("503"),
    session: "rec-503",
    end: {
      kind: "model-error",
      detail: '503: {"message":"service unavailable for key [redacted] and Bearer [redacted]"}',
      cause: 503,
    },
    replies: 1,
    results: 0,
    used: { input: 0, all: 0 },
  },
  {
    name: "401",
    stdout: text("401"),
    session: "rec-401",
    end: {
      kind: "model-error",
      detail: 'not logged in: set TEST_KEY to a key the provider accepts (401: {"message":"Incorrect API key provided: [redacted]"})',
      cause: "login",
    },
    replies: 1,
    results: 0,
    used: { input: 0, all: 0 },
  },
];

const line = (...flags: readonly string[]): readonly string[] =>
  [process.execPath, "--no-env-file", "--config=/dev/null", "--no-install", PROGRAM, "--store", "/pi", ...flags];
const COMMAND_LINES: CommandLines = {
  model: line("--model", "some-model"),
  provider: line("--provider", "some-provider", "--model", "some-model"),
  profile: "refused",
  readOnly: line("--read-only"),
  singleCall: line("--single-call"),
  off: line("--thinking", "off"),
  minimal: line("--thinking", "minimal"),
  low: line("--thinking", "low"),
  medium: line("--thinking", "medium"),
  high: line("--thinking", "high"),
  xhigh: line("--thinking", "xhigh"),
  max: line("--thinking", "max"),
  together: line("--session", "session-0001", "--model", "some-model", "--thinking", "high", "--max-turns", "37", "--read-only", "--added-by-owner"),
};

for (const { law, holds } of adapterLaws(adapter, RECORDED, COMMAND_LINES)) test(law, holds);

test("a session that goes on prints its own reply and the whole session's total", () => {
  const heard = adapter.hear({ stdout: text("session"), stderr: "" });
  assert.equal(heard.session, "rec-session");
  assert.deepEqual(heard.turns.map((turn) => turn.role), ["assistant"]);
  assert.deepEqual(heard.total, { input: 200, all: 220 });
});

test("a tool round reports the session's total without per-reply counts on its turns", () => {
  const heard = adapter.hear({ stdout: text("tool"), stderr: "" });
  assert.deepEqual(heard.total, { input: 200, all: 220 });
  for (const turn of heard.turns.filter((one) => one.role === "assistant")) {
    assert.equal(turn.inputTokens, 0);
    assert.equal(turn.tokens, undefined);
  }
});

test("the endpoint marks its models as reasoning when WEEF_PI_REASONING is set", async () => {
  const models = await modelsFor(
    { provider: "openai-compatible", modelId: "test" },
    {
      WEEF_PI_BASE_URL: "http://127.0.0.1:1/v1", WEEF_PI_API_KEY_ENV: "TEST_KEY", WEEF_PI_MODELS: "test",
      TEST_KEY: "key-for-the-test", WEEF_PI_REASONING: "true",
    },
  );
  const model = models.getModel("openai-compatible", "test");
  assert.ok(model !== undefined);
  assert.equal(model.reasoning, true);
  assert.equal((model.compat as { readonly supportsReasoningEffort?: boolean }).supportsReasoningEffort, true);
});

test("a provider of pi-ai that takes either of two key variables is built when only the second is set", async () => {
  const key = "second-variable-key-not-real";
  const models = await modelsFor(
    { provider: "qwen-token-plan-cn", modelId: "deepseek-v4-flash-0731" },
    { QWEN_TOKEN_PLAN_CN_API_KEY: key },
  );
  assert.ok(models !== undefined);
  assert.equal(credentialVariable(), "QWEN_TOKEN_PLAN_CN_API_KEY");
  assert.equal(redactSecrets(`refused the key ${key}`), "refused the key [redacted]");
  await assert.rejects(
    modelsFor({ provider: "qwen-token-plan-cn", modelId: "deepseek-v4-flash-0731" }, {}),
    (why: unknown) => why instanceof ModelFailure && why.cause === "login"
      && why.detail.includes("QWEN_TOKEN_PLAN_TEAM_CN_API_KEY or QWEN_TOKEN_PLAN_CN_API_KEY"),
  );
});
