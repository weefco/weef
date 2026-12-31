import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Prompt } from "@weefco/weef-core";
import type { Adapter } from "../src/adapter.ts";
import { roundsIn } from "../src/rounds.ts";
import { bareEnv } from "./support/env.ts";
import standin from "./support/standin-adapter.ts";

const prompt = (workDir: string): Prompt => ({
  id: "a#0/1", key: "a#0", text: "go", launch: { prompt: "go", model: { provider: "harness", modelId: "default" }, workDir, wallS: 60, transientRetries: 0, boundedRetries: 0, turnCap: { bound: "turns", value: 1 } },
});

test("a round that no process ever has ends, and none can have it later", async () => {
  const home = mkdtempSync(join(tmpdir(), "weef-rounds-"));
  // Without a PATH the shell finds no `ln`, so it goes without saying which process it is.
  const rounds = roundsIn(join(home, "rounds"), standin, [], () => ({ PATH: "/none" }));
  const running = rounds.send(prompt(home));
  const dir = rounds.dirOf("a#0/1");
  const long = new Date(Date.now() - 60_000);
  utimesSync(join(dir, "prompt.json"), long, long);
  assert.equal((await running.ended).death?.kind, "interrupted");
  assert.equal(readFileSync(join(dir, "pid"), "utf8"), "none");
  await running.end();
});

test("an agent that was through as its limit was reached is through", async () => {
  const home = mkdtempSync(join(tmpdir(), "weef-rounds-"));
  const rounds = roundsIn(join(home, "rounds"), standin, [], () => bareEnv());
  const dir = rounds.dirOf("a#0/1");
  mkdirSync(dir, { recursive: true });
  const lines = [{ type: "session", id: "s" }, { type: "reply", call: true, tokens: 1 }, { type: "result", text: "" }, { type: "reply", text: "done", tokens: 1 }, { type: "end" }];
  for (const [name, text] of [["prompt.json", JSON.stringify({ ...prompt(home), nth: 1 })], ["pid", "999999999"], ["stdout", lines.map((line) => JSON.stringify(line)).join("\n")], ["exit", "0"], ["capped", "1"]] as const) writeFileSync(join(dir, name), text);
  assert.equal((await rounds.rejoin()["a#0/1"]?.ended)?.death, undefined);
});

test("a text before the prompt reaches the program on stdin, and the run keeps the prompt alone", async () => {
  const home = mkdtempSync(join(tmpdir(), "weef-rounds-"));
  const script = join(home, "script.json");
  writeFileSync(script, JSON.stringify({ "a#0": { says: { ok: true } } }));
  const goal = "/status Say whether the build is green.";
  // As an adapter may ask: a text that ends apart from the prompt.
  const marking = { ...standin, start: (asked: Parameters<typeof standin.start>[0]) => ({ ...standin.start(asked), before: "\n" }) };
  const rounds = roundsIn(join(home, "rounds"), marking, [], () => ({ ...bareEnv(), WEEF_STANDIN: script }));
  const running = rounds.send({ ...prompt(home), text: goal });
  assert.equal((await running.ended).death, undefined);
  const dir = rounds.dirOf("a#0/1");
  assert.equal(readFileSync(join(dir, "prompt.txt"), "utf8"), `\n${goal}`);
  assert.equal(JSON.parse(readFileSync(join(dir, "prompt.json"), "utf8")).text, goal);
  const asked = (await running.said())[0]?.parts[0];
  assert.equal(asked?.kind === "text" ? asked.text : undefined, goal);
  const calls = readFileSync(`${script}.log`, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { readonly prompt: string });
  assert.equal(calls[0]?.prompt, `\n${goal}`);
  await running.end();
});

test("a round is there for others to see only once its prompt is, and not while its program is made out", async () => {
  const home = mkdtempSync(join(tmpdir(), "weef-rounds-"));
  const at = { json: "", text: "" };
  const seen: boolean[] = [];
  const looking = { ...standin, start: (asked: Parameters<typeof standin.start>[0]) => { seen.push(existsSync(at.json)); return standin.start(asked); } };
  const rounds = roundsIn(join(home, "rounds"), looking, [], () => { seen.push(existsSync(at.json)); return bareEnv(); });
  const dir = rounds.dirOf("a#0/1");
  Object.assign(at, { json: join(dir, "prompt.json"), text: join(dir, "prompt.txt") });
  const calledAtMs = Date.now();
  const running = rounds.send(prompt(home));
  assert.deepEqual(seen, [false, false]);
  assert.ok(statSync(at.text).mtimeMs <= statSync(at.json).mtimeMs);
  assert.equal(running.sentAtMs, statSync(at.json).mtimeMs);
  assert.ok((running.sentAtMs ?? 0) > calledAtMs - 100);
  await running.ended;
  assert.equal(rounds.rejoin()["a#0/1"]?.sentAtMs, running.sentAtMs, "the driver after this one counts from the same instant");
});

test("a prompt that a driver before this one never got out is told as it goes out now", async () => {
  const home = mkdtempSync(join(tmpdir(), "weef-rounds-"));
  const rounds = roundsIn(join(home, "rounds"), standin, [], () => bareEnv());
  const dir = rounds.dirOf("a#0/1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "prompt.json"), JSON.stringify({ ...prompt(home), text: "as it was", nth: 1 }));
  assert.deepEqual([rounds.rejoin(), rounds.isNew(prompt(home))], [{}, true]);
  const running = rounds.send({ ...prompt(home), text: "with a word more" });
  assert.partialDeepStrictEqual(await running.said(), [{ role: "user", parts: [{ text: "with a word more" }] }]);
  await running.end();
});

test("a reply that failed and that the harness asks again for itself is no turn at its limit", async () => {
  const home = mkdtempSync(join(tmpdir(), "weef-rounds-"));
  // Two replies that failed and Pi asks again by itself, as this program plays it, and only then the reply that answered.
  const program = [
    'const say = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);',
    'require("node:fs").readFileSync(0, "utf8");',
    'say({ type: "session", id: "s" });',
    'say({ type: "reply", text: "busy", error: "503: overloaded", tokens: 5 });',
    'setTimeout(() => say({ type: "reply", text: "busy", error: "503: overloaded", tokens: 5 }), 100);',
    'setTimeout(() => { say({ type: "reply", text: "ok", tokens: 1 }); say({ type: "end" }); }, 1800);',
  ].join("\n");
  const flaky: Adapter = {
    ...standin,
    name: "flaky",
    start: () => ({ argv: [process.execPath, "-e", program] }),
    hear: ({ stdout }) => {
      const lines = stdout.split("\n").flatMap((line) => line.startsWith("{") ? [JSON.parse(line) as Record<string, unknown>] : []);
      const turns = lines.flatMap((line) => line["type"] === "reply"
        ? [{ role: "assistant" as const, parts: [{ kind: "text" as const, text: String(line["text"]) }], answered: line["error"] === undefined, inputTokens: Number(line["tokens"]) }]
        : []);
      const session = lines.find((line) => line["type"] === "session")?.["id"];
      return {
        turns,
        ...(typeof session === "string" ? { session } : {}),
        ...(lines.some((line) => line["type"] === "end") ? { end: "complete" as const } : {}),
      };
    },
  };
  const rounds = roundsIn(join(home, "rounds"), flaky, [], () => bareEnv());
  const running = rounds.send(prompt(home));
  const ended = await running.ended;
  assert.equal(ended.death, undefined);
  assert.ok(ended.turns.some((turn) => turn.role === "assistant" && turn.answered));
  assert.equal(existsSync(join(rounds.dirOf("a#0/1"), "capped")), false);
  await running.end();
});
