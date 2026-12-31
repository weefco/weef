// A login at its limit makes a step late, and never makes one fail that does not fail without the word for it. Each world is played
// twice: once with a harness that says `limit`, and once with one that has only the words, which is any other error.
import assert from "node:assert/strict";
import test from "node:test";
import { answerFence } from "../src/engine/answer.ts";
import type { ChildDeath } from "../src/engine/state.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { hostEnv, next, open, spoke, tell, view, want, type Host, type Round, type Run, type Turn } from "../src/index.ts";
import { rng, type Rng } from "./support/gen.ts";

const SEED = Number(process.env["GAUNTLET_SEED"] ?? 20261231);
const CASES = Number(process.env["GAUNTLET_CASES"] ?? 400);

const SENTENCE = "Every credential is rate-limited; it asks nothing.";
const WORKED: readonly Turn[] = [
  { role: "assistant", parts: [{ kind: "toolCall" }], answered: true, inputTokens: 10 },
  { role: "tool", parts: [{ kind: "text", text: "ok" }], answered: true, inputTokens: 0 },
];
const host = (nowMs: number, draw: number): Host => ({ nowMs, draw: () => draw, files: { read: () => undefined, count: () => 0, answer: () => undefined } });

/** What the machine is like at every instant, whoever asks. */
type World = {
  readonly step: JsonObject;
  readonly draw: number;
  /** The login is at its limit from the one to the other, and Hermes says so in 100 ms. */
  readonly limits: readonly { readonly fromMs: number; readonly toMs: number; readonly saysMs?: number; readonly afterWork: boolean }[];
  /** How long the work takes. */
  readonly worksMs: number;
  /** What other fault some asks meet, by their number, after some work or none. */
  readonly faults: ReadonlyMap<number, { readonly death: ChildDeath; readonly turns: readonly Turn[] }>;
};

function worldOf(r: Rng): World {
  let atMs = r.chance(0.8) ? 0 : r.int(20_000);
  const limits = Array.from({ length: 1 + r.int(3) }, () => {
    const fromMs = atMs;
    const toMs = fromMs + r.pick([1_000, 4_000, 15_000, 120_000, 1_500_000, 20_000_000]) + r.int(5_000);
    atMs = toMs + r.int(400_000);
    // The named end may be right, a little late as one cut to the minute is, wrong either way, or missing.
    const saysMs = r.pick([undefined, toMs, toMs + 60_000, toMs - 3_000, toMs + 3_000_000, fromMs - 1, Number.NaN]);
    return { fromMs, toMs, afterWork: r.chance(0.1), ...(saysMs === undefined ? {} : { saysMs }) };
  });
  const other: readonly ChildDeath[] = [
    { kind: "model-error", detail: "overloaded", cause: 503 }, { kind: "model-error", detail: "HTTP 429: Rate limit reached", cause: 429 },
    { kind: "model-error", detail: "HTTP 429: Insufficient balance. Please recharge.", cause: 429 }, { kind: "exit", code: 1, capture: "it only names a rate limit" },
  ];
  const lasting = r.pick(other);
  return {
    step: { timeout: r.pick([5, 60, 400, 3600, 86_400]), retry: { transient: r.int(4), bounded: r.int(2) } },
    draw: r.pick([0, 0.2, 0.5, 0.99]), limits, worksMs: r.pick([0, 500, 30_000, 500_000]),
    // Some faults pass, and an account without credit or a broken setup answers every ask with the same one.
    faults: r.chance(0.25) ? new Map(Array.from({ length: 12 }, (_, nth) => [nth, { death: lasting, turns: [] }]))
      : new Map(Array.from({ length: r.int(3) }, () => [r.int(6), { death: r.pick(other), turns: r.pick([[], WORKED]) }])),
  };
}

type Played = { readonly asks: readonly number[]; readonly record: JsonObject; readonly endMs: number; readonly whys: readonly (string | undefined)[] };

/** `told` is whether the harness has the word `limit` for it. */
function play({ step, draw, limits, worksMs, faults }: World, told: boolean): Played {
  const graph: JsonObject = { name: "limit", nodes: [{ id: "a", type: "agent", goal: "answer", ...step }], result: "a" };
  const door = open(graph, { env: hostEnv(), model: { provider: "p", modelId: "m" }, runDir: "/weef-limit" }, host(0, draw));
  assert.ok("run" in door);
  let run: Run = door.run;
  let nowMs = 0;
  const [asks, whys]: [number[], (string | undefined)[]] = [[], []];
  /** The end of a round, and of nothing else. */
  let due: { readonly id: string; readonly round: Extract<Round, { readonly state: "ended" }> } | undefined;
  for (let pass = 0; pass < 5000; pass += 1) {
    const wanted = want(run);
    if (wanted.result !== undefined) return { asks, whys, endMs: nowMs, record: (wanted.result.records as unknown as Record<string, JsonObject>)["a"] ?? {} };
    const [prompt] = wanted.prompts;
    if (prompt !== undefined && due?.id !== prompt.id) {
      const fault = faults.get(asks.length);
      asks.push(nowMs);
      const limit = limits.find(({ fromMs, toMs }) => fromMs <= nowMs && nowMs < toMs);
      const death: ChildDeath | undefined = limit === undefined ? fault?.death
        : { kind: "model-error", detail: SENTENCE, ...(told ? { cause: "limit" as const, ...(limit.saysMs === undefined ? {} : { untilMs: limit.saysMs }) } : {}) };
      due = { id: prompt.id, round: {
        state: "ended", endedAtMs: nowMs + (limit === undefined ? worksMs : 100),
        turns: limit !== undefined ? limit.afterWork ? WORKED : [] : fault?.turns ?? spoke(answerFence({ ok: true })), ...(death === undefined ? {} : { death }),
      } };
    }
    if (prompt === undefined) {
      const at = view(run).steps[0];
      assert.ok(at?.state === "running" && at.retryAtMs !== undefined, "it is neither asked nor waits to be");
      whys.push(at.retryWhy);
    }
    const [endsMs, wakesMs] = [prompt === undefined ? Infinity : due?.round.endedAtMs ?? Infinity, wanted.wakeAtMs ?? Infinity];
    nowMs = Math.max(nowMs, Math.min(endsMs, wakesMs));
    const rounds: Record<string, Round> = prompt === undefined || due === undefined ? {}
      : { [prompt.id]: endsMs <= wakesMs ? due.round : { state: "running", turns: [] } };
    run = next(run, { rounds }, host(nowMs, draw));
  }
  assert.fail("the step never ended");
}

test("a step that a limit does not make fail today is not touched by the word for it, and one that it does waits as long as its time allows", () => {
  const seen = { same: 0, saved: 0, late: 0 };
  for (let nth = 0; nth < CASES; nth += 1) {
    const world = worldOf(rng(SEED + nth));
    const where = `GAUNTLET_SEED=${String(SEED + nth)} GAUNTLET_CASES=1: ${JSON.stringify({ ...world, faults: [...world.faults] })}`;
    const [plain, told] = [play(world, false), play(world, true)];
    assert.deepEqual(told.asks.slice(0, plain.asks.length), plain.asks, `it is asked when it would be without the word: ${where}`);
    if (plain.record["status"] === "done" || told.asks.length === plain.asks.length) {
      assert.deepEqual([told.record, told.endMs], [plain.record, plain.endMs], `it ends as without the word: ${where}`);
      seen.same += 1;
    }
    const { transient, bounded } = world.step["retry"] as { readonly transient: number; readonly bounded: number };
    // An account without credit, a crash and a provider that is busy are no limit, whatever their words are.
    assert.ok(plain.asks.length <= 1 + transient + bounded, `without the word it is asked ${String(plain.asks.length)} times: ${where}`);
    const limitAt = (ms: number) => world.limits.find(({ fromMs, toMs }) => fromMs <= ms && ms < toMs);
    // What an agent has begun is not done twice for free.
    assert.ok(told.asks.slice(0, -1).every((ms) => limitAt(ms)?.afterWork !== true), `it is asked again after work: ${where}`);
    assert.ok(told.whys.every((why) => why !== undefined && why !== ""), `each wait says why: ${where}`);
    const timeoutMs = Number(world.step["timeout"]) * 1000;
    if (transient === 0) assert.deepEqual(told.asks, plain.asks, `transient 0 is no second try: ${where}`);
    // One that failed at the limit had no room left for the wait: no shorter one was open to it.
    const last = told.asks.at(-1) ?? 0;
    if (told.record["status"] === "failed" && String(told.record["error"]).includes(SENTENCE) && transient > 0 && limitAt(last)?.afterWork === false) {
      const says = limitAt(last)?.saysMs ?? Number.NaN;
      const waitMs = says > last + 100 ? says - last - 100 : 1000 * 300 * (0.8 + 0.4 * world.draw);
      // A paid retry may have moved the end of its time, and then this is only the least it had.
      assert.ok(last + 100 + waitMs >= timeoutMs - 1, `it had time to wait: ${where}`);
      seen.late += 1;
    }
    if (plain.record["status"] === "failed" && told.record["status"] === "done") seen.saved += 1;
  }
  if (CASES >= 400) assert.ok(seen.same > 20 && seen.saved > 20 && seen.late > 20, `the worlds are too alike: ${JSON.stringify(seen)}`);
});

test("a wait for a limit ends with a kill, and a run taken up again keeps to its end", () => {
  const graph: JsonObject = { name: "limit", nodes: [{ id: "a", type: "agent", goal: "answer", timeout: 3600, retry: { transient: 1, bounded: 0 } }], result: "a" };
  const door = open(graph, { env: hostEnv(), model: { provider: "p", modelId: "m" }, runDir: "/weef-limit" }, host(0, 0.5));
  assert.ok("run" in door);
  let run: Run = door.run;
  for (const nowMs of [0, 2000]) {
    run = next(run, { rounds: {} }, host(nowMs, 0.5));
    const id = want(run).prompts[0]?.id ?? "";
    run = next(run, { rounds: { [id]: { state: "ended", endedAtMs: nowMs, turns: [], death: { kind: "model-error", detail: SENTENCE, cause: "limit", untilMs: 900_000 } } } }, host(nowMs, 0.5));
  }
  const waits = view(run).steps[0];
  assert.ok(waits?.state === "running");
  assert.deepEqual([waits.retryAtMs, waits.retryWhy, want(run).wakeAtMs, want(run).prompts], [900_000, `model error: ${SENTENCE}`, 900_000, []]);
  assert.deepEqual(want(next(JSON.parse(JSON.stringify(run)) as Run, { rounds: {} }, host(500_000, 0.5))).wakeAtMs, 900_000);
  const ended = tell(run, [{ id: "k", do: "kill", step: "a" }], { rounds: {} }, host(3000, 0.5));
  assert.equal((want(ended).records as unknown as Record<string, JsonObject>)["a"]?.["error"], "killed by its owner");
});
