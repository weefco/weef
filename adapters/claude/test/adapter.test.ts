// What the adapter owes the host, on real output of the version installed here, less the paths of the machine, the lists of what is
// installed on it and the signatures of thoughts.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deathClass } from "../../../packages/core/src/engine/children.ts";
import { isAskedAgain } from "../../../packages/host/test/early-end.ts";
import { adapterLaws, type CommandLines, type Recorded } from "@weefco/weef/laws";
import { validate, hostEnv } from "@weefco/weef-core";
import type { Agent } from "@weefco/weef";
import adapter from "../src/index.ts";

const DIR = fileURLToPath(new URL("./recorded/", import.meta.url));
const text = (name: string): string => readFileSync(join(DIR, name), "utf8");

const RECORDED: readonly Recorded[] = [
  {
    name: "bad-model",
    stdout: text("bad-model.jsonl"),
    session: "9f5d59dc-07eb-4f91-a2e9-9f7010f97af5",
    end: {
      kind: "model-error",
      detail: "There's an issue with the selected model (no-such-model). It may not exist or you may not have access to it. Run --model to pick a different model.",
      cause: 404,
    },
    replies: 0,
    results: 0,
  },
  {
    name: "resumed",
    stdout: text("resumed.jsonl"),
    session: "9789b129-5535-4c30-a117-a32f19b6be9d",
    says: '{"n": 8}',
    end: "complete",
    replies: 1,
    results: 0,
    used: { input: 69, all: 25188 },
  },
  {
    // Its first reply comes in four events, with the result of its first call between them; a subagent made two replies more, which are
    // no part of this conversation, and what it used is in `model_usage_since_last_result` alone.
    name: "subagent",
    stdout: text("subagent.jsonl"),
    session: "7e3d363a-2a74-4e80-bad2-60c6abade8fc",
    says: '{"n": 9}',
    end: "complete",
    replies: 2,
    results: 2,
    used: { input: 17973, all: 63186 },
  },
  {
    name: "tool",
    stdout: text("tool.jsonl"),
    session: "9789b129-5535-4c30-a117-a32f19b6be9d",
    says: '{"n": 7}',
    end: "complete",
    replies: 2,
    results: 1,
    used: { input: 13208, all: 50043 },
  },
  {
    name: "turn-limit",
    stdout: text("turn-limit.jsonl"),
    session: "f974c424-9554-4bd0-88a2-11b24f69a3fe",
    end: { kind: "turn-limit", turns: 2 },
    replies: 1,
    results: 1,
    used: { input: 11024, all: 24971 },
  },
  // The program as it is installed, with a server in place of the model's that turns it away.
  {
    name: "throttled",
    stdout: text("throttled.jsonl"),
    session: "59188609-bf4e-4733-b122-e4796d7ab3ed",
    end: { kind: "model-error", detail: "API Error: Server is temporarily limiting requests · This request would exceed your account's rate limit. Please try again later.", cause: 429 },
    replies: 0,
    results: 0,
  },
  {
    name: "overloaded",
    stdout: text("overloaded.jsonl"),
    session: "4215664a-94c6-465a-8d3e-2324e0f7b7bf",
    end: { kind: "model-error", cause: 503 },
    replies: 0,
    results: 0,
  },
  {
    name: "connection-lost",
    stdout: text("connection-lost.jsonl"),
    session: "56d870df-92c8-4406-9fd7-f2926cc0402b",
    end: { kind: "model-error", cause: "connection" },
    replies: 0,
    results: 0,
  },
  {
    name: "spend-limit",
    stdout: text("spend-limit.jsonl"),
    session: "21c5e867-edba-423c-9d62-302aa85bc3e0",
    end: { kind: "model-error", cause: "quota" },
    replies: 0,
    results: 0,
  },
  {
    // Its own words say that it has no login, and no status is there either way. It names the command that makes one.
    name: "logged-out",
    stdout: text("logged-out.jsonl"),
    session: "00000000-0000-4000-8000-000000000001",
    end: { kind: "model-error", detail: "not logged in: run claude auth login (Not logged in · Please run /login)", cause: "login" },
    replies: 0,
    results: 0,
  },
  {
    // Each reply was cut off at the output limit and the program asked for the rest three times by itself; a local server stood in for
    // the model's, so the ids of its replies and requests are made up.
    name: "cut-off",
    stdout: text("cut-off.jsonl"),
    session: "f7cd2c95-a403-4970-a78d-5dee3e026b67",
    end: {
      kind: "model-error",
      detail: "API Error: Claude's response exceeded the 128000 output token maximum. To configure this behavior, set the CLAUDE_CODE_MAX_OUTPUT_TOKENS environment variable.",
    },
    replies: 4,
    results: 0,
    used: { input: 440, all: 4640 },
  },
  // One that was interrupted while its command ran.
  {
    name: "interrupted",
    stdout: text("interrupted.jsonl"),
    session: "0f765d42-2437-4ba1-be32-fb24967a3177",
    end: { kind: "interrupted" },
    replies: 1,
    results: 1,
    used: { input: 9584, all: 21620 },
  },
];

const line = (...asked: readonly string[]): readonly string[] => ["claude", "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "auto", ...asked];

// By `claude --help`, which is silent on `--max-turns`: `turn-limit` was recorded with it; an agent names its tools in its `init` event:
// Glob, Grep and Read with the line of `readOnly`, and none with that of `singleCall`.
const COMMAND_LINES: CommandLines = {
  model: line("--model", "some-model"),
  provider: "refused",
  profile: "refused",
  readOnly: line("--tools", "Read,Grep,Glob", "--strict-mcp-config", "--allowedTools", "Read,Grep,Glob"),
  singleCall: line("--tools", "", "--strict-mcp-config"),
  off: "refused",
  minimal: "refused",
  low: line("--effort", "low"),
  medium: line("--effort", "medium"),
  high: line("--effort", "high"),
  xhigh: line("--effort", "xhigh"),
  max: line("--effort", "max"),
  together: line(
    "--tools", "Read,Grep,Glob", "--strict-mcp-config", "--allowedTools", "Read,Grep,Glob", "--model", "some-model", "--effort", "high",
    "--name", "some title", "--max-turns", "37",
    "--resume", "session-0001", "--added-by-owner",
  ),
};

// A prompt that begins with a slash is one of the program's own commands: it answers by itself and no model sees the goal.
test("a line break stands in front of every prompt", () => {
  for (const session of [undefined, "session-0001"]) {
    assert.equal(adapter.start({ agent: { key: "a#0" }, session, promptFile: "/round/prompt.txt", args: [] }).before, "\n");
  }
});

test("every recording has a row", () => {
  assert.deepEqual(RECORDED.map(({ name }) => `${name}.jsonl`).sort(), readdirSync(DIR).sort());
});

for (const { law, holds } of adapterLaws(adapter, RECORDED, COMMAND_LINES)) test(law, holds);

const startOf = (agent: Partial<Agent> = {}) => adapter.start({ agent: { key: "a#0", ...agent }, session: undefined, promptFile: "/round/prompt.txt", args: [] });

test("a step is started without background tasks, so it ends with its answer", () => {
  assert.equal(startOf().env?.["CLAUDE_CODE_DISABLE_BACKGROUND_TASKS"], "1");
});

test("a step that names a level takes the owner's effort variable out of the environment", () => {
  assert.ok(Object.hasOwn(startOf({ thinking: "low" }).env ?? {}, "CLAUDE_CODE_EFFORT_LEVEL"));
  assert.equal(startOf({ thinking: "low" }).env?.["CLAUDE_CODE_EFFORT_LEVEL"], undefined);
  assert.ok(!Object.hasOwn(startOf().env ?? {}, "CLAUDE_CODE_EFFORT_LEVEL"));
});

test("a read_only step is allowed its three tools, not only given them", () => {
  assert.deepEqual(startOf({ readOnly: true }).argv.slice(7), ["--tools", "Read,Grep,Glob", "--strict-mcp-config", "--allowedTools", "Read,Grep,Glob"]);
});

test("the door takes claude's own model names", () => {
  const door = adapter.door({}, undefined);
  assert.ok(door?.models !== undefined);
  const env = { ...hostEnv(), models: door.models };
  for (const model of ["haiku", "sonnet", "opus"]) {
    const judged = validate({ name: "door", nodes: [{ id: "a", type: "agent", goal: "Answer.", model }] }, env);
    assert.equal(judged.ok, true, `${model}: ${JSON.stringify(judged.ok ? [] : judged.errors)}`);
    if (judged.ok) assert.equal((judged.baked["nodes"] as Record<string, unknown>[])[0]?.["model"], model);
  }
});

test("a second round is billed for itself, so it says no total, which the host takes for that of the session", () => {
  const rounds = ["tool.jsonl", "resumed.jsonl", "subagent.jsonl"].map((name) => adapter.hear({ stdout: text(name), stderr: "" }));
  assert.deepEqual(rounds.map(({ total }) => total), [undefined, undefined, undefined]);
  assert.deepEqual(rounds.map(({ turns }) => turns.reduce((all, turn) => all + (turn.tokens ?? turn.inputTokens), 0)), [50043, 25188, 63186]);
});

test("a harness with no login is not_logged_in, and says the command of the harness that makes one", () => {
  const heard = adapter.hear({ stdout: text("logged-out.jsonl"), stderr: "" });
  assert.equal(deathClass(heard.end === undefined || heard.end === "complete" ? { kind: "exit", code: 0, capture: "" } : heard.end), "not_logged_in");
  assert.equal(heard.end !== undefined && heard.end !== "complete" && heard.end.kind === "model-error" ? heard.end.detail : undefined, "not logged in: run claude auth login (Not logged in · Please run /login)");
});

test("a 401 names the login command and keeps what the harness said", () => {
  const stdout = JSON.stringify({
    type: "result", subtype: "success", is_error: true, num_turns: 1, api_error_status: 401, api_error: "authentication_error",
    result: "Invalid API key · Please run /login", session_id: "00000000-0000-4000-8000-000000000001",
  });
  const heard = adapter.hear({ stdout, stderr: "" });
  assert.equal(deathClass(heard.end === undefined || heard.end === "complete" ? { kind: "exit", code: 0, capture: "" } : heard.end), "not_logged_in");
  assert.deepEqual(heard.end, { kind: "model-error", detail: "not logged in: run claude auth login (Invalid API key · Please run /login)", cause: "login" });
});

test("a round with no model_usage_since_last_result is billed from its replies as before", () => {
  const stdout = text("tool.jsonl").trimEnd().split("\n").map((line) => {
    const event = JSON.parse(line) as Record<string, unknown>;
    delete event["model_usage_since_last_result"];
    return JSON.stringify(event);
  }).join("\n");
  const heard = adapter.hear({ stdout, stderr: "" });
  assert.equal(heard.total, undefined);
  const replies = heard.turns.filter((turn) => turn.role === "assistant");
  assert.deepEqual(
    { input: replies.reduce((all, turn) => all + turn.inputTokens, 0), all: replies.reduce((all, turn) => all + (turn.tokens ?? turn.inputTokens), 0) },
    { input: 13208, all: 50043 },
  );
});

test("an agent that is ended at its first line is asked again, in no session that its harness does not have", () => isAskedAgain({
  name: adapter.name, module: fileURLToPath(new URL("../src/index.ts", import.meta.url)), program: "claude", recording: fileURLToPath(new URL("./recorded/tool.jsonl", import.meta.url)), resumes: "--resume",
  // As it printed it, without its counts, which are all 0.
  refusal: { stdout: JSON.stringify({
    type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, session_id: "00000000-0000-0000-0000-000000000000",
    errors: ["No conversation found with session ID: 00000000-0000-0000-0000-000000000000"], startup_failure_reason: "resume_target_not_found",
  }) },
}));
