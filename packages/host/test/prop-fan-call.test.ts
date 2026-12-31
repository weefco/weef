// For any failed fan-out, the amend call that the news offers changes what its agents are told, once its place is filled in, and a long list
// of items is not copied into the news. The graphs are random, and the words of the next prompts are what is checked.
import assert from "node:assert/strict";
import test from "node:test";
import { rng } from "../../core/test/support/gen.ts";
import { NO_FILES } from "../../core/test/support/simulate.ts";
import { amendment, hostEnv, next, open, tell, view, want, type Host, type Round, type Run } from "@weefco/weef-core";
import * as Result from "effect/Result";
import { wordsOf } from "../src/news.ts";
import { patched } from "../src/patch.ts";

const SEED = Number(process.env["GAUNTLET_SEED"] ?? "20261231") >>> 0;
const CASES = Number(process.env["GAUNTLET_CASES"] ?? "300");
const NEW = "Do it in another way.";

function play(seed: number, seen: Set<string>): string | undefined {
  const r = rng(seed);
  const isLong = r.chance(0.2);
  const list = Array.from({ length: isLong ? 60 : 1 + r.int(4) }, (_, at) => `${"part ".repeat(isLong ? 10 : 1)}${String(at)}`);
  const whose = r.pick(["none", "some", "all"] as const);
  const items = list.map((name, at) => whose === "all" || (whose === "some" && at % 2 === 1) ? { goal: `Take ${name}.` } : name);
  const hasTemplate = r.chance(0.6);
  const node = {
    id: "fan", type: "agent", retry: { transient: 0, bounded: 0 }, ...(!hasTemplate || r.chance(0.5) ? { goal: "Look at {item}." } : {}),
    fanout: { quorum_mode: "all", items, ...(hasTemplate ? { goal: "Get {item}." } : {}) },
  };
  // The gate keeps the run going, so the failure has a notice of its own.
  const graph = { name: "fan", nodes: [node, { id: "hold", type: "gate", question: "Go on?", options: ["yes"] }] };
  let nowMs = 1000;
  const host = (): Host => ({ nowMs: nowMs += 1, draw: () => 0, files: NO_FILES });
  const door = open(graph, { env: hostEnv(), runDir: "/tmp/weef-fan", model: { provider: "p", modelId: "m" } }, host());
  if (!("run" in door)) return JSON.stringify(door);
  const rounds: Record<string, Round> = {};
  let run: Run = door.run;
  for (let wakes = 0; wakes < 20 && view(run).steps[0]?.state !== "failed"; wakes += 1) {
    for (const { id, text } of want(run).prompts) {
      rounds[id] = { state: "ended", endedAtMs: nowMs, turns: [{ role: "user", parts: [{ kind: "text", text }], answered: true, inputTokens: 0 }], death: { kind: "exit", code: 1, capture: "it broke" } };
    }
    run = next(run, { rounds }, host());
  }
  if (view(run).steps[0]?.state !== "failed") return `the fan-out did not fail: ${JSON.stringify(view(run))}`;
  const words = wordsOf(run, "r", "/tmp/weef-fan", [{ id: "n", kind: "failure", step: "fan" } as never], (_verb, _run, more) => `call ${JSON.stringify(more)}`);
  if (words.length > 4000) return `the news has ${String(words.length)} characters`;
  const line = words.split("\n").find((one) => one.startsWith("To change it and run it again: call "));
  const readsTemplate = hasTemplate && whose !== "all";
  if (line === undefined) {
    seen.add("no call");
    return isLong && readsTemplate && words.includes("fanout.goal") ? undefined : `no call, and no word of what to change: ${words}`;
  }
  const patch = (JSON.parse(line.slice(line.indexOf("call ") + 5).replace("<another goal>", NEW)) as { readonly patch: unknown }).patch;
  const edited = patched(run, patch);
  if (Result.isFailure(edited)) return edited.failure.message;
  const plan = amendment(run, edited.success, { env: hostEnv() });
  if (!("launch" in plan)) return JSON.stringify(plan.refused).slice(0, 400);
  run = tell(run, [{ id: "c", do: "amend", launch: plan.launch, accept: plan.discarded }], { rounds }, host());
  const told = want(run).prompts.map(({ text }) => text.includes(NEW));
  seen.add(readsTemplate ? "the template" : hasTemplate ? "a template that nobody reads" : "no template");
  // An item with a goal of its own is not told that of the fan-out.
  const all = whose !== "some" || !readsTemplate;
  return told.length > 0 && (all ? told.every((is) => is) : told.some((is) => is)) ? undefined
    : `${String(told.filter((is) => is).length)} of the ${String(told.length)} agents that start are told the new goal: ${line.slice(0, 300)}`;
}

test("the call that is offered for a failed fan-out changes what its agents are told", () => {
  const seen = new Set<string>();
  for (let nth = 0; nth < CASES; nth += 1) {
    const seed = (SEED + nth * 7919) >>> 0;
    const wrong = play(seed, seen);
    if (wrong !== undefined) assert.fail(`GAUNTLET_SEED=${String(seed)} GAUNTLET_CASES=1: ${wrong}`);
  }
  if (CASES >= 300) for (const what of ["no call", "the template", "a template that nobody reads", "no template"]) assert.ok(seen.has(what), `no case had this: ${what}`);
});
