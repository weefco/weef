import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { hostEnv, localFiles, next, open, trace, want } from "@weefco/weef-core";
import { deathClass } from "../../../packages/core/src/engine/children.ts";
import { isAskedAgain } from "../../../packages/host/test/early-end.ts";
import { adapterLaws, type CommandLines, type Recorded } from "@weefco/weef/laws";
import adapter from "../src/index.ts";

const text = (name: string): string => readFileSync(new URL(`./recorded/${name}.jsonl`, import.meta.url), "utf8");
const SESSION = "01a2b888-9291-7df4-92cd-6b4fdfe5b284";

const RECORDED: readonly Recorded[] = [
  {
    name: "resumed",
    stdout: text("resumed"),
    session: SESSION,
    says: '{"n": 8}',
    end: "complete",
    replies: 1,
    results: 0,
    used: { input: 63, all: 2415 },
  },
  {
    name: "tool",
    stdout: text("tool"),
    session: SESSION,
    says: '{"n": 7}',
    end: "complete",
    replies: 2,
    results: 1,
    used: { input: 2329, all: 4629 },
  },
  {
    // The call that made the summary used 420 tokens: it counts for the budget and for nothing else.
    name: "pi-full",
    stdout: text("pi-full"),
    session: "01a2bada-e40b-7068-a6bc-db88038511a7",
    says: '{"n": 7}',
    end: "complete",
    replies: 2,
    results: 1,
    used: { input: 31100, all: 31540 },
  },
  {
    // Its first reply failed and Pi asked again by itself; the gateway named the model that answered.
    name: "pi-late",
    stdout: text("pi-late"),
    session: "01a2bb3b-0031-7720-be0e-10f2940e04b4",
    says: '{"n": 7}',
    end: "complete",
    replies: 2,
    results: 0,
    used: { input: 190, all: 206 },
  },
  {
    // Both replies were cut off at the output limit of the model, and the second one held a whole answer.
    name: "short",
    stdout: text("short"),
    session: "01a2bada-e4a7-7e20-92bb-9b8c0bd993b5",
    says: '{"n": 7}',
    end: { kind: "model-error", detail: "the reply was cut off at the output limit of the model, after 10 tokens" },
    replies: 2,
    results: 0,
    used: { input: 200, all: 330 },
  },
  {
    // No request was made: its own words say that it has no login, and stdout holds only its session.
    name: "logged-out",
    stdout: text("logged-out"),
    stderr: readFileSync(new URL("./recorded/logged-out.err", import.meta.url), "utf8"),
    session: "00000000-0000-4000-8000-000000000031",
    end: { kind: "model-error", detail: "not logged in: run /login in pi, or set the key of the provider in the environment (No API key found for the selected model.)", cause: "login" },
    replies: 0,
    results: 0,
  },
];

const line = (...asked: readonly string[]): readonly string[] => ["pi", "-p", "--mode", "json", ...asked];

// By `pi --help`. Pi keeps no turn limit, so `together` has none.
const COMMAND_LINES: CommandLines = {
  model: line("--model", "some-model"),
  provider: line("--provider", "some-provider", "--model", "some-model"),
  profile: "refused",
  readOnly: line("--tools", "read,grep,find,ls"),
  singleCall: line("--no-tools"),
  off: line("--thinking", "off"),
  minimal: line("--thinking", "minimal"),
  low: line("--thinking", "low"),
  medium: line("--thinking", "medium"),
  high: line("--thinking", "high"),
  xhigh: line("--thinking", "xhigh"),
  max: line("--thinking", "max"),
  together: line(
    "--session", "session-0001", "--model", "some-model", "--thinking", "high", "--name", "some title", "--tools", "read,grep,find,ls", "--added-by-owner",
  ),
};

for (const { law, holds } of adapterLaws(adapter, RECORDED, COMMAND_LINES)) test(law, holds);

test("a harness with no login is not_logged_in, and says the command of the harness that makes one", () => {
  const heard = adapter.hear({ stdout: text("logged-out"), stderr: readFileSync(new URL("./recorded/logged-out.err", import.meta.url), "utf8") });
  assert.equal(deathClass(heard.end === undefined || heard.end === "complete" ? { kind: "exit", code: 0, capture: "" } : heard.end), "not_logged_in");
  assert.equal(heard.end !== undefined && heard.end !== "complete" && heard.end.kind === "model-error" ? heard.end.detail : undefined, "not logged in: run /login in pi, or set the key of the provider in the environment (No API key found for the selected model.)");
});

test("a 401 names the login command and keeps what the harness said", () => {
  const message = { role: "assistant", content: [], stopReason: "error", errorMessage: "401 Unauthorized: Invalid API key", model: "m", usage: {} };
  const stdout = [JSON.stringify({ type: "message_end", message }), JSON.stringify({ type: "agent_settled" })].join("\n");
  const heard = adapter.hear({ stdout, stderr: "" });
  assert.equal(deathClass(heard.end === undefined || heard.end === "complete" ? { kind: "exit", code: 0, capture: "" } : heard.end), "not_logged_in");
  assert.deepEqual(heard.end, { kind: "model-error", detail: "not logged in: run /login in pi, or set the key of the provider in the environment (401 Unauthorized: Invalid API key)", cause: "login" });
});

test("a reply that was cut off at the output limit says so, and how many tokens it wrote", () => {
  const message = {
    role: "assistant", content: [], stopReason: "length", provider: "synthetic", model: "m",
    usage: { input: 40, output: 32768, cacheRead: 0, cacheWrite: 0, totalTokens: 32808 },
  };
  const stdout = [JSON.stringify({ type: "message_end", message }), JSON.stringify({ type: "agent_settled" })].join("\n");
  const heard = adapter.hear({ stdout, stderr: "" });
  assert.deepEqual(heard.end, {
    kind: "model-error",
    detail: "the reply was cut off at the output limit of the model, after 32768 tokens",
  });
  // It reached the provider, so it uses up no free retry.
  assert.deepEqual(heard.turns.map((turn) => turn.answered), [true]);
});

test("what the call that made a summary used counts for the tokens of the round, and not for its input", () => {
  const heard = adapter.hear({ stdout: text("pi-full"), stderr: "" });
  const replies = heard.turns.filter((turn) => turn.role === "assistant");
  assert.deepEqual(replies.map((turn) => [turn.inputTokens, turn.tokens]), [[100, 110], [31000, 31430]]);
  assert.deepEqual({
    input: replies.reduce((all, turn) => all + turn.inputTokens, 0),
    tokens: replies.reduce((all, turn) => all + (turn.tokens ?? 0), 0),
  }, { input: 31100, tokens: 31540 });
});

test("the record names the model that answered, and not the one that was asked for", () => {
  const heard = adapter.hear({ stdout: text("pi-late"), stderr: "" });
  assert.deepEqual(heard.turns.filter((turn) => turn.role === "assistant").map((turn) => turn.modelId), ["late-2026-12-01", "late-2026-12-01"]);
});

test("a provider that Pi does not know is an unresolved model, with no reply at all", () => {
  const heard = adapter.hear({ stdout: "", stderr: 'Error: Unknown provider "x". Use --list-models to see available providers/models.\n' });
  assert.deepEqual(heard.turns, []);
  assert.deepEqual(heard.end, {
    kind: "model-error",
    detail: 'Unknown provider "x". Use --list-models to see available providers/models.',
    cause: 404,
  });
  assert.equal(heard.end === undefined || heard.end === "complete" ? undefined : deathClass(heard.end), "unresolved_model");
});

test("a step whose last reply was cut off after a whole json block ends partial, keeps its answer, and says it was cut off", () => {
  const heard = adapter.hear({ stdout: text("short"), stderr: "" });
  const death = heard.end === "complete" ? undefined : heard.end;
  assert.deepEqual(death, { kind: "model-error", detail: "the reply was cut off at the output limit of the model, after 10 tokens" });
  const runDir = mkdtempSync(join(tmpdir(), "weef-cut-"));
  const host = () => ({ nowMs: 0, draw: () => 0, files: localFiles(runDir) });
  const door = open({ name: "cut", nodes: [{ id: "a", type: "agent", goal: "answer" }] }, { env: hostEnv(), runDir, model: { provider: "pi", modelId: "m" } }, host());
  assert.ok("run" in door, "the door refused the graph");
  let run = door.run;
  const prompts = want(run).prompts;
  assert.equal(prompts.length, 1);
  run = next(run, { rounds: { [prompts[0]!.id]: { state: "ended", turns: heard.turns, endedAtMs: 0, ...(death === undefined ? {} : { death }) } } }, host());
  const shown = trace(run);
  assert.ok(shown !== undefined, "the run has no trace to read its step from");
  const row = (shown["nodes"] as Record<string, Record<string, unknown>>)["a"];
  assert.deepEqual([row?.["status"], row?.["error_class"], row?.["output"]], ["partial", "unknown", { n: 7 }]);
  assert.equal(row?.["error"], "model error: the reply was cut off at the output limit of the model, after 10 tokens (answer harvested from stdout)");
});

test("what a reply wrote to the cache is new input", () => {
  const message = {
    role: "assistant", content: [{ type: "text", text: "hi" }], stopReason: "stop", provider: "synthetic", model: "m",
    usage: { input: 10, output: 4, cacheRead: 1000, cacheWrite: 500, totalTokens: 1514 },
  };
  const heard = adapter.hear({ stdout: `${JSON.stringify({ type: "message_end", message })}\n`, stderr: "" });
  assert.deepEqual(heard.turns.map((turn) => [turn.inputTokens, turn.tokens]), [[510, 1514]]);
});

test("an agent that is ended at its first line is asked again, in no session that its harness does not have", () => isAskedAgain({
  name: adapter.name, module: fileURLToPath(new URL("../src/index.ts", import.meta.url)), program: "pi", recording: fileURLToPath(new URL("./recorded/tool.jsonl", import.meta.url)), resumes: "--session",
  refusal: { stderr: "No session found matching 'that id'" },
}));
