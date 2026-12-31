// What the reply to a command says is what became of the run: the test looks at the run before and after each command, and at nothing else.
import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject } from "../src/grammar/types.ts";
import { amendment, hostEnv, next, open, spoke, tell, view, want, type Command, type Host, type Receipt, type Round, type Run } from "../src/index.ts";
import { answerFence } from "../src/engine/answer.ts";
import { rng } from "./support/gen.ts";
import { NO_FILES } from "./support/simulate.ts";

const SEED = Number(process.env["GAUNTLET_SEED"] ?? "20261231") >>> 0;
const CASES = Number(process.env["GAUNTLET_CASES"] ?? "800");
type Told = Exclude<Receipt, { readonly refused: string }>;

function play(seed: number, seen: Set<string>): string | undefined {
  const r = rng(seed);
  const agent = (id: string, more: JsonObject = {}): JsonObject => ({ id, type: "agent", goal: `do ${id}`, retry: { transient: 0, bounded: 0 }, ...more });
  const gate = (id: string, after: string): JsonObject => ({ id, type: "gate", after: [after], question: "Go on?", options: ["yes", "no"], ...(r.chance(0.4) ? { default_option: "no", hold_timeout: 60 } : {}) });
  const graph = { name: "replies", item_concurrency: 1 + r.int(3), nodes: [
    agent("a"), gate("g", "a"), agent("b", { after: ["g"] }), ...(r.chance(0.5) ? [gate("h", "b")] : []),
    agent("fan", { ...(r.chance(0.3) ? { after: ["a"] } : {}), fanout: { goal: "get {item}", items: ["p", "q", "r"], quorum_mode: "all" } }),
  ] };
  let nowMs = 1000;
  let told = 0;
  // Now and then nobody has a seat, so what would start waits.
  let isFull = r.chance(0.2);
  const host = (): Host => ({ nowMs, draw: () => 0, files: NO_FILES, ...(isFull ? { seats: [] } : {}) });
  const door = open(graph, { env: hostEnv(), runDir: "/tmp/weef-replies", model: { provider: "p", modelId: "m" } }, host());
  if (!("run" in door)) return JSON.stringify(door);
  let run: Run = door.run;
  const rounds: Record<string, Round> = {};
  const settle = (): void => {
    for (let before = ""; before !== JSON.stringify(run);) {
      before = JSON.stringify(run);
      for (const { id } of want(run).prompts) rounds[id] ??= { state: "running", turns: [] };
      run = JSON.parse(JSON.stringify(next(run, { rounds }, host()))) as Run;
    }
  };
  const placeOf = (key: string): string => key.split("@")[0]?.replace(/^(a|b)#0$/u, "$1") ?? key;
  /** The agents at work and the gates that ask, by step, and by item in a fan-out. */
  const atWork = (): readonly string[] => [...want(run).prompts.map(({ key }) => placeOf(key)), ...view(run).steps.flatMap((step) => step.state === "asking" ? [String(step.id)] : [])].sort();
  const stateOf = (): Readonly<Record<string, string>> => Object.fromEntries(view(run).steps.map(({ id, state }) => [String(id), state]));
  const looks = (): string => JSON.stringify([view(run), atWork()]);
  /** `over` in what the check is given names the fan-out of which an item is over. */
  const command = (what: Omit<Command, "id"> & Partial<Command>, check: (reply: Told, was: { readonly atWork: readonly string[]; readonly states: Readonly<Record<string, string>>; readonly over: readonly string[] }) => string | undefined): string | undefined => {
    const id = `c${String(told += 1)}`;
    const was = { atWork: atWork(), states: stateOf(), over: view(run).steps.flatMap(({ id: one, items }) => items?.some(({ state }) => state === "done" || state === "failed") === true ? [String(one)] : []) };
    const looked = looks();
    run = JSON.parse(JSON.stringify(tell(run, [{ ...what, id } as Command], { rounds }, host()))) as Run;
    const reply = run.receipts?.[id];
    settle();
    const words = `${JSON.stringify({ ...what, launch: undefined })} said ${JSON.stringify(reply)}, before ${JSON.stringify(was)}, after ${JSON.stringify({ atWork: atWork(), states: stateOf(), held: run.held, over: run.ended?.verdict })}`;
    if (reply === undefined) return `no reply: ${words}`;
    if ("refused" in reply) {
      seen.add(`${what.do} refused ${reply.refused}`);
      return reply.why !== "" && looks() === looked ? undefined : `a refusal that did something: ${words}`;
    }
    seen.add(what.do);
    const wrong = check(reply, was);
    return wrong === undefined ? undefined : `${wrong}: ${words}`;
  };
  const endedIn = ({ ended = [] }: Told): readonly string[] => ended.map((one) => typeof one === "string" ? one : one.item === undefined ? one.step : `${one.step}#${String(one.item)}`).sort();
  const same = (one: readonly string[], other: readonly string[]): boolean => JSON.stringify(one) === JSON.stringify(other);
  /** By whom each gate was answered. */
  const answered = new Map<string, string>();
  settle();
  for (let act = 0; act < 14; act += 1) {
    const dice = r.int(12);
    let wrong: string | undefined;
    if (dice < 5) {
      const going = want(run).prompts.filter(({ id }) => rounds[id]?.state === "running");
      const one = going[r.int(Math.max(1, going.length))];
      if (one !== undefined) rounds[one.id] = r.chance(0.3) ? { state: "ended", endedAtMs: nowMs, turns: [], death: { kind: "exit", code: 1, capture: "it broke" } } : { state: "ended", endedAtMs: nowMs, turns: spoke(answerFence({ ok: 1 })) };
      nowMs += 1;
      if (r.chance(0.25)) isFull = !isFull;
      settle();
    } else if (dice === 5) { nowMs += 61_000; isFull = false; settle(); }
    else if (dice < 8) {
      const [name, value] = [r.pick(["g", "h", "b"]), r.pick(["yes", "no", "maybe"])];
      const by = answered.get(name);
      const isDefault = by === undefined && stateOf()[name] === "done";
      wrong = command({ do: "answer", gate: name, value }, ({ gate: at, answer, goesOn }) => {
        answered.set(name, value);
        if (at !== name || answer !== value) return "another answer";
        return goesOn === (run.ended === undefined && !run.held) ? undefined : "goesOn is not what the run does";
      });
      const reply = run.receipts?.[`c${String(told)}`];
      if (wrong === undefined && reply !== undefined && "refused" in reply && /already answered/u.test(reply.why) && (by === undefined || !reply.why.includes(`'${by}'`))) wrong = `nobody answered so: ${reply.why}`;
      if (isDefault && name !== "b") seen.add("a gate that took its default");
    } else if (dice === 8) {
      const step = r.pick(["a", "b", "fan"]);
      wrong = command({ do: "kill", step }, (reply, was) => {
        const mine = was.atWork.filter((one) => one.split("#")[0] === step);
        if (!same(endedIn(reply), mine)) return "ended names not what was at work";
        if ((reply.says === undefined) !== (mine.length > 0)) return "says";
        const isBegun = was.over.includes(step);
        if (reply.says !== undefined) seen.add(isBegun ? "a kill between two items" : "a kill before the start");
        return reply.says !== undefined && /will not start$/u.test(reply.says) === isBegun ? "a step that had started is said not to start" : undefined;
      });
    } else if (dice === 9) {
      wrong = command({ do: "stop" }, (reply, was) => {
        if (was.atWork.length === 0) seen.add("a stop of nothing");
        return !same(endedIn(reply), was.atWork) ? "ended names not what was at work" : (reply.says === undefined) === (was.atWork.length === 0) ? "a stop that says nothing" : undefined;
      });
    } else if (dice === 10) {
      wrong = command({ do: "retry" }, ({ again = [] }, was) =>
        same([...again].map(String).sort(), Object.keys(was.states).filter((id) => ["failed", "skipped"].includes(was.states[id] ?? "") && stateOf()[id] !== was.states[id]).sort()) ? undefined : "again names not what starts over");
    } else {
      const to = structuredClone(run.launch.graph) as unknown as { nodes: { id: string; goal?: string; fanout?: { goal: string } }[] };
      const node = to.nodes.find(({ id }) => id === r.pick(["a", "b", "fan"]));
      if (node?.fanout !== undefined) node.fanout.goal += "!";
      else if (node !== undefined) node.goal += "!";
      const plan = amendment(run, to as unknown as JsonObject, { env: hostEnv() });
      if ("launch" in plan) wrong = command({ do: "amend", launch: plan.launch, accept: plan.discarded }, (reply, was) =>
        !same(endedIn(reply), was.atWork.filter((one) => plan.affected?.map(String).includes(one.split("#")[0] ?? "") ?? false)) ? "ended names not what was at work"
          : same((reply.changed ?? []).map(String), node === undefined ? [] : [node.id]) ? undefined : "changed names not the step that was edited");
    }
    if (wrong !== undefined) return wrong;
  }
  return undefined;
}

test("the reply to a command says what became of the run", { timeout: 30_000 + CASES * 20 }, () => {
  const seen = new Set<string>();
  for (let nth = 0; nth < CASES; nth += 1) {
    const seed = (SEED + nth * 7919) >>> 0;
    const wrong = play(seed, seen);
    if (wrong !== undefined) assert.fail(`GAUNTLET_SEED=${String(seed)} GAUNTLET_CASES=1: ${wrong}`);
  }
  if (CASES >= 800) for (const what of ["answer", "kill", "stop", "retry", "amend", "answer refused duplicate", "a gate that took its default", "a kill between two items", "a kill before the start", "a stop of nothing"]) assert.ok(seen.has(what), `no play had this: ${what}; ${[...seen].join(", ")}`);
});
