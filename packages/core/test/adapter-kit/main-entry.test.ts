import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { answer, drive, hostEnv, localFiles, open, parseGraph, trace, view, type Prompt, type Run, type Turn } from "../../src/index.ts";

const SAYS = "```json\n{\"ok\": true}\n```";

function opened(text: string) {
  const parsed = parseGraph("g.json", text);
  if ("refused" in parsed) return parsed;
  const runDir = mkdtempSync(join(tmpdir(), "weef-entry-"));
  return open(parsed.graph, { env: hostEnv(), runDir, model: { provider: "p", modelId: "m" } }, { nowMs: Date.now(), draw: Math.random, files: localFiles(runDir) });
}

function accepted(graph: object) {
  const door = opened(JSON.stringify(graph));
  assert.ok("run" in door, "the door refused the graph");
  return door;
}

/** Drives a run until it is over or held; every child answers at once, for `inputTokens` or for `tokens` in all. */
async function driven(first: Run, { inputTokens = 0, tokens, saved = [first], onSave = () => {} }: { readonly inputTokens?: number; readonly tokens?: number; readonly saved?: Run[]; readonly onSave?: (run: Run) => void } = {}): Promise<readonly Run[]> {
  const turnsOf = ({ text }: Prompt): readonly Turn[] => [
    { role: "user", parts: [{ kind: "text", text }], answered: true, inputTokens: 0 },
    { role: "assistant", parts: [{ kind: "text", text: SAYS }], answered: true, inputTokens, tokens },
  ];
  await drive({
    load: () => saved.at(-1),
    save: (run) => { saved.push(run); onSave(run); },
    send: (prompt) => ({ said: () => turnsOf(prompt), ended: Promise.resolve({ turns: turnsOf(prompt), endedAtMs: Date.now() }), end: () => {} }),
    rejoin: () => ({}),
    probe: () => assert.fail("no gate asks for a check"),
  }, () => first);
  return saved;
}

const refusalOf = (text: string) => {
  const door = opened(text);
  assert.ok("refused" in door, "the door took the graph");
  return door.refused;
};

test("a run its budget stopped is partial to a person, and has no trace while it goes on", async () => {
  const { run } = accepted({
    name: "spent", budget: { tokens: 500 },
    nodes: [{ id: "one", type: "agent", goal: "spend" }, { id: "two", type: "agent", goal: "never starts", after: ["one"] }], result: "two",
  });
  const saved = await driven(run, { inputTokens: 900 });
  const last = saved.at(-1) as Run;
  assert.equal(last.ended?.verdict, "partial", "the engine says what the trace says");
  const shown = trace(last);
  assert.equal(shown?.["verdict"], "partial");
  assert.deepEqual(saved.slice(0, -1).map(trace).filter((one) => one !== undefined), []);
});

test("a budget counts all that a reply used, and max_input_tokens only what it was billed for its input", async () => {
  const { run } = accepted({
    name: "cached", budget: { tokens: 500 },
    nodes: [{ id: "one", type: "agent", goal: "read", max_input_tokens: 500 }, { id: "two", type: "agent", goal: "never starts", after: ["one"] }], result: "two",
  });
  const { steps } = view((await driven(run, { inputTokens: 100, tokens: 900 })).at(-1) as Run);
  assert.deepEqual(steps.map((step) => [step.id, step.state, "spend" in step ? step.spend : undefined, "errorClass" in step ? step.errorClass : undefined]),
    [["one", "done", 900, undefined], ["two", "failed", undefined, "budget_exhausted"]]);
});

test("the trace of a held run names its gates, and the one after the answer how it ended", async () => {
  const { run } = accepted({
    name: "asks",
    nodes: [{ id: "ok", type: "gate", question: "go?", options: ["yes", "no"] }, { id: "last", type: "agent", goal: "answer", after: ["ok"] }], result: "last",
  });
  const held = (await driven(run)).at(-1) as Run;
  const shown = trace(held);
  assert.deepEqual([shown?.["verdict"], shown?.["runner_exit"]], ["held", "held at ok"]);
  const answered = answer(held, "ok", "yes");
  assert.ok("run" in answered, "the gate did not take its answer");
  const over = trace((await driven(answered.run)).at(-1) as Run);
  assert.deepEqual([over?.["verdict"], over?.["result"]], ["done", { node: "last", status: "done", output: { ok: true } }]);
});

test("an owner is told once of each thing, though the driver dies between a save and its telling", async () => {
  const { run } = accepted({
    name: "tells",
    nodes: [{ id: "plan", type: "agent", goal: "plan" }, { id: "ok", type: "gate", question: "go?", options: ["yes", "no"], after: ["plan"] }, { id: "last", type: "agent", goal: "answer", after: ["ok"] }],
  });
  // What an adapter keeps: the documents, and the ids of the notices it has sent.
  const saved = [run];
  const sent: string[] = [];
  const told: string[] = [];
  const tell = (now: Run): void => {
    for (const notice of view(now).notices) {
      if (sent.includes(notice.id)) continue;
      told.push("step" in notice ? `${notice.kind} ${notice.step}` : notice.kind);
      sent.push(notice.id);
    }
  };
  let deaths = 0;
  /** Lives until the first save that has something to tell, and dies there. */
  const dying = (now: Run): void => {
    if (view(now).notices.some(({ id }) => !sent.includes(id))) { deaths += 1; throw new Error("died"); }
  };
  for (const reply of [undefined, "yes"]) {
    if (reply !== undefined) {
      const answered = answer(saved.at(-1) as Run, "ok", reply);
      assert.ok("run" in answered, "the gate did not take its answer");
      saved.push(answered.run);
    }
    await assert.rejects(driven(run, { saved, onSave: dying }), /died/u);
    tell(saved.at(-1) as Run);
    await driven(run, { saved, onSave: tell });
  }
  assert.deepEqual([deaths, told, view(saved.at(-1) as Run).state], [2, ["question ok", "end"], "over"]);
});

test("open says what the door warns of, and the run goes on", async () => {
  const fan = (items: readonly string[]) => ({ name: "race", nodes: [{ id: "fan", type: "agent", goal: "do {item}", fanout: { items, quorum: 1 } }], result: "fan" });
  const { run, warnings } = accepted(fan(["a", "b", "c"]));
  assert.deepEqual(warnings.map((row) => typeof row === "string" ? row : [row.node, row.field]), [["fan", "fanout.quorum"]]);
  assert.equal(trace((await driven(run)).at(-1) as Run)?.["verdict"], "done");
  assert.deepEqual(accepted(fan(["a"])).warnings, []);
});

test("a graph file is refused for its size before it is parsed, for what is no JSON, and by the door for the rest", () => {
  const tooLarge = refusalOf(`{${" ".repeat(1_048_576)}`);
  assert.equal(tooLarge.errorType, "graph_unreadable");
  assert.match(tooLarge.error, /exceeds 1048576 bytes/u);
  const noJson = refusalOf("{");
  assert.equal(noJson.errorType, "graph_unreadable");
  assert.match(noJson.error, /^g\.json is not valid JSON/u);
  assert.equal(refusalOf("[]").errorType, "graph_invalid");
  // The limit is one of bytes: this text has fewer characters than it allows.
  assert.equal(refusalOf(JSON.stringify("é".repeat(600_000))).errorType, "graph_unreadable");
});
