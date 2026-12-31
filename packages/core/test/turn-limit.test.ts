import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonObject } from "../src/grammar/types.ts";
import { hostEnv, localFiles, next, open, want, type Host, type Prompt, type Round, type Run, type Turn } from "../src/index.ts";
import { turnLimitWarning } from "../../host/src/library.ts";

const GOAL = "Write 1 2 3 to out.txt, calling a tool for each number.";
const SCHEMA: JsonObject = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };

function opened(graph: JsonObject) {
  const runDir = mkdtempSync(join(tmpdir(), "weef-turn-limit-"));
  let nowMs = 0;
  const at = (ms: number): Host => ({ nowMs: Math.max(nowMs, ms), draw: () => 0, files: localFiles(runDir) });
  const keep = (ms: number): void => { nowMs = Math.max(nowMs, ms); };
  const door = open({ name: "turn-limit", ...graph }, { env: hostEnv(), runDir, model: { provider: "p", modelId: "m" } }, at(0));
  assert.ok("run" in door, JSON.stringify(door));
  return { run: door.run, at, keep };
}

const userTurn = (text: string): Turn => ({ role: "user", parts: [{ kind: "text", text }], answered: true, inputTokens: 0 });
const toolTurn: Turn = { role: "assistant", parts: [{ kind: "toolCall" }], answered: true, inputTokens: 10 };
const answerTurn = (text: string): Turn => ({ role: "assistant", parts: [{ kind: "text", text }], answered: true, inputTokens: 10 });

function ask(run: Run): Prompt {
  const prompts = want(run).prompts;
  assert.equal(prompts.length, 1, JSON.stringify(prompts));
  return prompts[0] as Prompt;
}

function turnLimitRun(schema: boolean) {
  const { run: start, at, keep } = opened({
    nodes: [{ id: "a", type: "agent", goal: GOAL, max_turns: 2, ...(schema ? { schema: SCHEMA } : {}) }],
  });
  const first = ask(start);
  const died: Round = { state: "ended", turns: [userTurn(first.text), toolTurn, toolTurn], endedAtMs: 1000, death: { kind: "turn-limit", turns: 2 } };
  const afterDeath = next(start, { rounds: { [first.id]: died } }, at(1000));
  const wake = want(afterDeath).wakeAtMs;
  assert.ok(wake !== undefined, "the re-drive has a wait");
  keep(wake);
  const secondRun = next(afterDeath, { rounds: { [first.id]: died } }, at(wake));
  const second = ask(secondRun);
  return { first, second, died, secondRun, at, keep };
}

test("after a turn limit the re-drive says how many turns are left and asks for the answer, not the task again", () => {
  const { first, second } = turnLimitRun(true);
  const text = second.text;
  assert.notEqual(text, first.text, "the task went out again");
  assert.ok(!text.includes(GOAL), text);
  for (const said of ["limit of 2 turns", "as many again", "Do not start over", "Finish with what you have", "give your answer", "## Required answer shape"]) {
    assert.ok(text.includes(said), `${JSON.stringify(said)} is missing: ${text}`);
  }
  assert.ok(text.includes(`\`\`\`json\n{"properties":{"ok":{"type":"boolean"}},"required":["ok"],"type":"object"}\n\`\`\``), text);
  assert.deepEqual(second.launch, first.launch, "the launch is the same");
});

test("the short prompt goes out without a shape when the step has no schema", () => {
  const { second } = turnLimitRun(false);
  assert.ok(second.text.includes("limit of 2 turns"), second.text);
  assert.ok(!second.text.includes("## Required answer shape"), second.text);
});

test("an answer to the short prompt ends the run done", () => {
  const { first, second, died, secondRun, at } = turnLimitRun(true);
  const answered = next(secondRun, {
    rounds: {
      [first.id]: died,
      [second.id]: { state: "ended", turns: [userTurn(second.text), answerTurn("```json\n{\"ok\": true}\n```")], endedAtMs: 11_000 },
    },
  }, at(11_000));
  const { result, records } = want(answered);
  assert.equal(result?.verdict, "done");
  assert.deepEqual((records as unknown as Record<string, JsonObject>)["a"]?.["output"], { ok: true });
});

test("a turn limit with no assistant turn never gets the short text: with no tool progress there is no re-drive", () => {
  const { run: start, at, keep } = opened({ nodes: [{ id: "a", type: "agent", goal: GOAL, max_turns: 2 }] });
  const first = ask(start);
  // A harness that keeps no session until the first reply: the capped process printed nothing usable.
  const died: Round = { state: "ended", turns: [userTurn(first.text)], endedAtMs: 1000, death: { kind: "turn-limit", turns: 2 } };
  const afterDeath = next(start, { rounds: { [first.id]: died } }, at(1000));
  const { result, prompts } = want(afterDeath);
  assert.equal(result?.verdict, "failed");
  assert.deepEqual(prompts, []);
  keep(1000);
});

test("the saved-graph turn limit warning says the agent is told the limit is reached, not handed the task again", () => {
  const said = turnLimitWarning({ nodes: [{ id: "a", type: "agent", max_turns: 5 }] }) ?? "";
  assert.match(said, /^max_turns: set on a\. /u);
  assert.ok(said.includes("reached its limit"), said);
  assert.ok(said.includes("as many turns again"), said);
  assert.ok(said.includes("cap_exhausted"), said);
  assert.ok(!said.includes("same prompt again"), said);
});

test("after a time limit the re-drive still sends the whole prompt", () => {
  const { run: start, at, keep } = opened({ nodes: [{ id: "a", type: "agent", goal: GOAL, timeout: 5 }] });
  const first = ask(start);
  const running: Round = { state: "running", turns: [userTurn(first.text), toolTurn] };
  assert.equal(want(start).wakeAtMs, 5000);
  keep(5000);
  const walled = next(start, { rounds: { [first.id]: running } }, at(5000));
  const wake = want(walled).wakeAtMs;
  assert.ok(wake !== undefined, "the re-drive has a wait");
  keep(wake);
  const second = ask(next(walled, { rounds: { [first.id]: running } }, at(wake)));
  assert.equal(second.text, first.text);
});
