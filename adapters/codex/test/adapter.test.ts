// What the adapter of codex owes the host, on real output of the program as it is installed.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { deathClass } from "../../../packages/core/src/engine/children.ts";
import adapter from "../src/index.ts";
import { isAskedAgain } from "../../../packages/host/test/early-end.ts";
import { adapterLaws, type CommandLines, type Recorded } from "@weefco/weef/laws";

const file = (name: string): string => readFileSync(new URL(`./recorded/${name}`, import.meta.url), "utf8");

// Read off each recorded file: replies are `agent_message` items; results are the `item.completed` lines of a tool item.
const RECORDED: readonly Recorded[] = [
  {
    // two replies, one command: 29924 input tokens, 27194 of them cached, 58 out.
    name: "tool.jsonl",
    stdout: file("tool.jsonl"),
    session: "01a2b887-4b52-7282-b41c-9f5bdef7e78b",
    says: "\"n\": 7",
    end: "complete",
    replies: 2,
    results: 1,
    used: { input: 2730, all: 29982 },
  },
  {
    // one reply, no tool: 44976 input tokens, 42206 of them cached, 72 out.
    name: "resumed.jsonl",
    stdout: file("resumed.jsonl"),
    session: "01a2b887-4b52-7282-b41c-9f5bdef7e78b",
    says: "\"n\": 8",
    end: "complete",
    replies: 1,
    results: 0,
    used: { input: 2770, all: 45048 },
  },
  {
    // no reply: one error item, then turn.failed with status 400 and the model refused as unsupported.
    name: "bad-model.jsonl",
    stdout: file("bad-model.jsonl"),
    session: "01a2b888-8a49-77e3-9261-5f72f2558bc4",
    end: {
      kind: "model-error",
      detail: "The 'no-such-model' model is not supported when using Codex with a ChatGPT account.",
      cause: 400,
    },
    replies: 0,
    results: 0,
  },
  {
    // a collab tool call, then one reply: two replies to the model, one result.
    name: "collab.jsonl",
    stdout: file("collab.jsonl"),
    session: "01a2bb59-8b86-72d0-aa09-39faa8e5c6b0",
    says: "\"n\": 5",
    end: "complete",
    replies: 2,
    results: 1,
    used: { input: 3177, all: 44294 },
  },
  {
    // an MCP tool call whose result holds its text in `result.content`: the tool turn keeps "poked".
    name: "mcp.jsonl",
    stdout: file("mcp.jsonl"),
    session: "01a2bad9-997a-7e43-bcac-429bb2003c93",
    says: "done",
    end: "complete",
    replies: 2,
    results: 1,
    used: { input: 120, all: 220 },
  },
  {
    // three tool calls in a row, with no line between them: each call after a result is a reply of its own.
    name: "three-calls.jsonl",
    stdout: file("three-calls.jsonl"),
    session: "01a2bdda-951c-78f2-9bdf-fc708f40a804",
    says: "\"n\":9",
    end: "complete",
    replies: 4,
    results: 3,
    used: { input: 4229, all: 161471 },
  },
  {
    // a 404 in plain words, with no JSON around it: the status is still its cause.
    name: "e404.jsonl",
    stdout: file("e404.jsonl"),
    session: "01a2badc-df48-7540-8f3c-3ed655e6be2f",
    end: { kind: "model-error", detail: "unexpected status 404 Not Found: The model does not exist, url: http://127.0.0.1:8080/v1/responses", cause: 404 },
    replies: 0,
    results: 0,
  },
  {
    // "Quota exceeded" is the account at a limit.
    name: "quota.jsonl",
    stdout: file("quota.jsonl"),
    session: "01a2bade-0701-73a3-9652-1cf33c4abff1",
    end: { kind: "model-error", detail: "Quota exceeded. Check your plan and billing details.", cause: "quota" },
    replies: 0,
    results: 0,
  },
  {
    // Its own ten tries got 401 each time, with no login to be made by one.
    name: "logged-out.jsonl",
    stdout: file("logged-out.jsonl"),
    session: "00000000-0000-4000-8000-000000000021",
    end: { kind: "model-error", detail: "not logged in: run codex login (unexpected status 401 Unauthorized: Missing bearer or basic authentication in header)", cause: "login" },
    replies: 0,
    results: 0,
  },
  {
    // a reply that was cut off at the output limit: its text is there, and the round fails with the reason.
    name: "cut-off.jsonl",
    stdout: file("cut-off.jsonl"),
    session: "01a2c00d-d0a4-71a3-b279-9f37b6e6a05c",
    end: { kind: "model-error", detail: "stream disconnected before completion: Incomplete response returned, reason: max_output_tokens" },
    replies: 1,
    results: 0,
  },
];

const line = (...asked: readonly string[]): readonly string[] => ["codex", "exec", "--json", "--skip-git-repo-check", ...asked, "-"];

// By `codex exec --help`, which names no levels (`codex debug models` lists `low` to `max`, and `none` and `minimal` for no model),
// and codex names no sessions and keeps no turn limit, so `together` has neither.
const COMMAND_LINES: CommandLines = {
  model: line("--approve-for-me", "-m", "some-model"),
  provider: "refused",
  profile: line("--approve-for-me", "-p", "ops"),
  readOnly: line("-s", "read-only", "--ignore-user-config", "--disable", "apps", "--disable", "plugins"),
  singleCall: "refused",
  off: line("--approve-for-me", "-c", 'model_reasoning_effort="none"'),
  minimal: line("--approve-for-me", "-c", 'model_reasoning_effort="minimal"'),
  low: line("--approve-for-me", "-c", 'model_reasoning_effort="low"'),
  medium: line("--approve-for-me", "-c", 'model_reasoning_effort="medium"'),
  high: line("--approve-for-me", "-c", 'model_reasoning_effort="high"'),
  xhigh: line("--approve-for-me", "-c", 'model_reasoning_effort="xhigh"'),
  max: line("--approve-for-me", "-c", 'model_reasoning_effort="max"'),
  together: line(
    "-s", "read-only", "--ignore-user-config", "--disable", "apps", "--disable", "plugins", "-m", "some-model", "-c", 'model_reasoning_effort="high"',
    "--added-by-owner", "resume", "session-0001",
  ),
};

for (const { law, holds } of adapterLaws(adapter, RECORDED, COMMAND_LINES)) test(law, holds);

test("a harness with no login is not_logged_in, and says the command of the harness that makes one", () => {
  const heard = adapter.hear({ stdout: file("logged-out.jsonl"), stderr: "" });
  assert.equal(deathClass(heard.end === undefined || heard.end === "complete" ? { kind: "exit", code: 0, capture: "" } : heard.end), "not_logged_in");
  assert.equal(heard.end !== undefined && heard.end !== "complete" && heard.end.kind === "model-error" ? heard.end.detail : undefined, "not logged in: run codex login (unexpected status 401 Unauthorized: Missing bearer or basic authentication in header)");
});

test("a 401 names the login command and keeps what the harness said", () => {
  const stdout = JSON.stringify({ type: "turn.failed", error: { message: "unexpected status 401 Unauthorized: Invalid API key" } });
  const heard = adapter.hear({ stdout, stderr: "" });
  assert.equal(deathClass(heard.end === undefined || heard.end === "complete" ? { kind: "exit", code: 0, capture: "" } : heard.end), "not_logged_in");
  assert.deepEqual(heard.end, { kind: "model-error", detail: "not logged in: run codex login (unexpected status 401 Unauthorized: Invalid API key)", cause: "login" });
});

test("an MCP tool call's result keeps the text of its content blocks", () => {
  const tool = adapter.hear({ stdout: file("mcp.jsonl"), stderr: "" }).turns.find((turn) => turn.role === "tool");
  assert.deepEqual(tool?.parts, [{ kind: "text", text: "poked" }]);
});

test("a session's own file gives the last total it counted, and nothing for a session without one", () => {
  const home = mkdtempSync(join(tmpdir(), "codex-used-"));
  const id = "01a2bade-068b-79f3-a5c8-9a0b1d3ada54";
  const folder = join(home, "sessions", "2026", "12", "28");
  mkdirSync(folder, { recursive: true });
  const count = (total: object | null): string => JSON.stringify({
    timestamp: "2026-12-28T04:17:23.000Z", type: "token_count", payload: { type: "token_count", info: total === null ? null : { total_token_usage: total } },
  });
  const lines = [
    count({ input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 }),
    count({ input_tokens: 200, cached_input_tokens: 80, output_tokens: 20 }),
    count(null),
  ];
  writeFileSync(join(folder, `rollout-2026-12-28T04-17-22-${id}.jsonl`), `${lines.join("\n")}\n`);
  assert.deepEqual(adapter.used?.({ id, home }), { input: 120, all: 220 });
  assert.equal(adapter.used?.({ id: "01a2bade-1111-7000-8000-000000000000", home }), undefined);
});

test("an agent that is ended at its first line is asked again, in no session that its harness does not have", () => isAskedAgain({
  name: adapter.name, module: fileURLToPath(new URL("../src/index.ts", import.meta.url)), program: "codex", recording: fileURLToPath(new URL("./recorded/tool.jsonl", import.meta.url)), resumes: "resume",
  // The words are made up: known is only that it refuses.
  refusal: { stderr: "there is no such session" },
}));
