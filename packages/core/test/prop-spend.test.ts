// Every token that an agent used is in the total of the run once, in whatever order rounds end and are asked for again, and commands, limits
// and waits come between, also before a new prompt is sent. The play keeps the bill itself, by the agent.
import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject } from "../src/grammar/types.ts";
import { amendment, hostEnv, next, open, tell, view, want, type ChildDeath, type Command, type Host, type Round, type Run, type Turn } from "../src/index.ts";
import { rng } from "./support/gen.ts";
import { NO_FILES } from "./support/simulate.ts";

const SEED = Number(process.env["GAUNTLET_SEED"] ?? "20261231") >>> 0;
const CASES = Number(process.env["GAUNTLET_CASES"] ?? "1000");
const DEATHS: readonly (ChildDeath | undefined)[] = [
  undefined, undefined, { kind: "exit", code: 1, capture: "it broke" }, { kind: "model-error", detail: "error code: 503" }, { kind: "interrupted", detail: "restart" }, { kind: "turn-limit" } as ChildDeath,
];

function play(seed: number, seen: Set<string>): string | undefined {
  const r = rng(seed);
  const agent = (id: string, more: JsonObject = {}): JsonObject =>
    ({ id, type: "agent", goal: `do ${id}`, timeout: 60, schema: { type: "object", required: ["n"] }, retry: { transient: r.int(2), bounded: r.int(3) }, ...more });
  const graph = { name: "spend", nodes: [
    agent("a"), agent("b", { after: ["a"] }),
    agent("fan", { fanout: { goal: "get {item}", items: ["p", "q", "r"], ...r.pick<JsonObject>([{ quorum_mode: "all" }, { quorum: 1 }, { quorum: 2, quorum_drain_s: 5 }]) } }),
  ] };
  let nowMs = 1000;
  let told = 0;
  const host = (): Host => ({ nowMs, draw: () => 0.5, files: NO_FILES });
  const door = open(graph, { env: hostEnv(), runDir: "/tmp/weef-spend", model: { provider: "p", modelId: "m" } }, host());
  if (!("run" in door)) return JSON.stringify(door);
  let run: Run = door.run;
  const rounds: Record<string, Round> = {};
  /** The conversation of each agent, over all of its rounds. A round has it whole from when it is sent. */
  const talks = new Map<string, Turn[]>();
  const story: string[] = [];
  const turn = (role: Turn["role"], text: string, inputTokens: number): Turn => ({ role, parts: [{ kind: "text", text }], answered: true, inputTokens });
  const say = (key: string, ...turns: readonly Turn[]): readonly Turn[] => { talks.set(key, [...talks.get(key) ?? [], ...turns]); return talks.get(key) ?? []; };
  const send = (): void => { for (const { id, key, text } of want(run).prompts) rounds[id] ??= { state: "running", sentAtMs: nowMs, turns: say(key, turn("user", text, 0)) }; };
  const wake = (passes: number, commands: readonly Command[] = []): void => {
    let left = commands;
    for (let pass = 0; pass < passes || left.length > 0; pass += 1) {
      send();
      const before = JSON.stringify(run);
      nowMs += 1;
      const asked = new Set(want(run).prompts.map(({ id }) => id));
      run = JSON.parse(JSON.stringify(left.length > 0 ? tell(run, left, { rounds }, host()) : next(run, { rounds }, host()))) as Run;
      if (left.length > 0 && Object.keys(rounds).some((id) => asked.has(id) && rounds[id]?.state === "ended")) seen.add("a command as a round ends");
      left = [];
      if (JSON.stringify(run) === before) return;
    }
  };
  const act = (passes: number, commands: readonly Command[]): void => {
    // An item that the quorum has cancelled is ended at the next wake: its row has what it had used by then, and it says nothing more here.
    const isCancelled = (key: string): boolean => view(run).steps.some(({ id, items }) => items?.[Number(/^fan#(\d+)/u.exec(key)?.[1] ?? NaN)]?.state === "failed" && id === "fan");
    const going = want(run).prompts.filter(({ id, key }) => rounds[id]?.state === "running" && !isCancelled(key));
    const one = going[r.int(Math.max(1, going.length))];
    const dice = r.int(10);
    if (one !== undefined && dice < 6) {
      const text = r.chance(0.5) ? "no answer" : "```json\n{\"n\": 1}\n```";
      const turns = say(one.key, turn("assistant", text, 1 + r.int(500)));
      const death = r.pick(DEATHS);
      rounds[one.id] = dice === 0 ? { state: "running", sentAtMs: nowMs, turns }
        : { state: "ended", sentAtMs: nowMs, endedAtMs: nowMs, turns, ...(death === undefined ? {} : { death }) };
      story.push(`${one.id} ${dice === 0 ? "goes on" : death?.kind ?? "ends"} (${text === "no answer" ? text : "an answer"})`);
    } else if (dice < 8) { nowMs += r.pick([3000, 20_000, 70_000]); story.push("time goes by"); }
    wake(passes, commands);
  };
  const command = (): readonly Command[] => {
    const id = `c${String(told += 1)}`;
    const what = r.int(4);
    if (run.ended !== undefined) { story.push("retry"); return [{ id, do: "retry" }]; }
    if (what === 0) { story.push("stop"); return [{ id, do: "stop" }]; }
    if (what < 3) { const step = r.pick(["a", "b", "fan"]); story.push(`kill ${step}`); return [{ id, do: "kill", step }]; }
    const to = structuredClone(run.launch.graph) as unknown as { nodes: { goal: string }[] };
    const node = to.nodes[r.int(3)] as { goal: string; fanout?: { goal: string } };
    if (node.fanout === undefined) node.goal += "!"; else node.fanout.goal += "!";
    const plan = amendment(run, to as unknown as JsonObject, { env: hostEnv() });
    if (!("launch" in plan)) return [];
    story.push("amend");
    return [{ id, do: "amend", launch: plan.launch, accept: plan.discarded }];
  };
  const check = (): string | undefined => {
    if (run.ended === undefined) return undefined;
    seen.add(run.ended.verdict);
    const billed = [...talks.values()].flat().reduce((sum, { inputTokens }) => sum + inputTokens, 0);
    const counted = view(run).spend ?? 0;
    return counted === billed ? undefined : `counted ${String(counted)}, used ${String(billed)}: ${story.join(" | ")}`;
  };
  wake(3);
  for (let nth = 0; nth < 6 + r.int(20); nth += 1) {
    act(r.pick([1, 1, 2, 60]), r.chance(0.2) ? command() : []);
    const wrong = check();
    if (wrong !== undefined) return wrong;
  }
  for (let left = 0; left < 60 && run.ended === undefined; left += 1) { nowMs += 70_000; act(60, []); }
  return run.ended === undefined ? `it never ends: ${story.join(" | ")}` : check();
}

test("every token that an agent used is in the total of the run once", { timeout: 30_000 + CASES * 20 }, () => {
  const seen = new Set<string>();
  for (let nth = 0; nth < CASES; nth += 1) {
    const seed = (SEED + nth * 7919) >>> 0;
    const wrong = play(seed, seen);
    if (wrong !== undefined) assert.fail(`GAUNTLET_SEED=${String(seed)} GAUNTLET_CASES=1: ${wrong}`);
  }
  if (CASES >= 1000) for (const what of ["done", "failed", "stopped", "a command as a round ends"]) assert.ok(seen.has(what), `no play had this: ${what}`);
});
