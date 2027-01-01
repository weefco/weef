// What agents leave running in their harness: weef has it ended for every agent that it cuts off and for all of a run that is stopped,
// or a reply and `status` name the step and say why not, whenever its driver dies. What an agent leaves that ends by itself lives on.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { rng } from "../../core/test/support/gen.ts";
import { killGroup, look } from "../src/processes.ts";
import { agent, box, driversOf, lives, until } from "./support/box.ts";
import { rowsIn, type Row } from "./support/left-adapter.ts";

type Note = { readonly step: string; readonly why: string };
const NEVER = "never";
const DAY_MS = 86_400_000;
const DIES = join(import.meta.dirname, "support/die-at-commit.mjs");
const SCHEMA = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };

function leaving(t: TestContext, seats: Readonly<Record<string, object>>, env: Readonly<Record<string, string>> = {}) {
  const at = box(seats, { harnesses: { talker: { module: join(import.meta.dirname, "support/left-adapter.ts") } } });
  Object.assign(at.env, { TALKER_HOME: at.home, ...env });
  t.after(() => { for (const { pid } of rowsIn(at.home)) killGroup(pid); });
  const left = (key?: string): readonly Row[] => rowsIn(at.home).filter((row) => key === undefined || row.key === key);
  return {
    ...at, left,
    living: (key?: string): readonly Row[] => left(key).filter(({ pid }) => lives(pid)),
    /** Until this many commands of an agent have been left. */
    has: (key: string, count = 1) => until(() => left(key).length, (length) => length >= count),
    says: (what?: "no" | "nothing" | "hang"): void => { const file = join(at.home, "left-says"); if (what === undefined) rmSync(file, { force: true }); else writeFileSync(file, what); },
    /** The sessions of each call that the harness got. */
    asked: (): readonly (readonly string[])[] => existsSync(join(at.home, "ends.jsonl")) ? readFileSync(join(at.home, "ends.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]) : [],
    notes: async (run: string, ...more: readonly string[]): Promise<readonly Note[]> => (await at.ok("status", run, ...more)).atWork ?? [],
    die: (run: string): void => { for (const pid of driversOf(run)) try { process.kill(pid, "SIGKILL"); } catch { /* It was over by then. */ } },
    /** Until no agent of a run is at work. */
    agents: (run: string) => until(() => look().allIn(join(at.home, "runs", run, "rounds")), (agents) => agents.length === 0),
    quiet: (run: string) => until(() => driversOf(run), (drivers) => drivers.length === 0),
    /** Makes all files of a round, or what weef keeps of its end, so much older than they are. */
    ages: (run: string, id: string, ms: number, isAll = false): void => {
      const round = join(at.home, "runs", run, "rounds", encodeURIComponent(id));
      for (const file of (isAll ? readdirSync(round) : ["left"]).map((name) => join(round, name))) utimesSync(file, new Date(), new Date(statSync(file).mtimeMs - ms));
    },
  };
}
const ENDS = { says: { ok: true }, leaves: 1 };
const WAITS = { waitsFor: NEVER, leaves: 1 };

/** What an agent does once it has left a command, and whether weef always cuts it off. */
const KINDS = {
  ends: { node: {}, seats: [ENDS] },
  fails: { node: { retry: { transient: 1, bounded: 0 } }, seats: [{ exit: 1, leaves: 1 }] },
  // It leaves one after the other until it is let go.
  waits: { node: {}, seats: [{ waitsFor: "go", says: { ok: true }, leaves: 20 }] },
  limit: { node: { timeout: 1, on_fail: "skip" }, seats: [WAITS], isCut: () => true },
  turns: { node: { max_turns: 1 }, seats: [{ ...WAITS, calls: 3 }], isCut: () => true },
  again: { node: { timeout: 2, on_fail: "skip", retry: { transient: 0, bounded: 1 } }, seats: [{ ...WAITS, calls: 1 }], isCut: () => true },
  fan: { node: { goal: "Do {item}.", fanout: { items: ["x", "y"] } }, seats: [ENDS, { waitsFor: "go", says: { ok: true }, leaves: 20 }] },
  quorum: { node: { goal: "Do {item}.", fanout: { items: ["x", "y", "z"], quorum: 1, quorum_drain_s: 0 } }, seats: [ENDS, WAITS, WAITS], isCut: (key: string) => !key.endsWith("#0") },
} as const;

test("nothing that an agent left is at work unnamed once weef has cut it off, and what the others left lives on", async (t) => {
  const seeds = Array.from({ length: process.env["GAUNTLET_DEEP"] === "1" ? 40 : 8 }, (_, nth) => Number(process.env["GAUNTLET_SEED"] ?? 1) + nth);
  await Promise.all(seeds.map(async (seed) => {
    const r = rng(seed);
    const kinds = new Map(["a", "b", "c", "d"].map((id) => [id, r.pick(Object.keys(KINDS) as (keyof typeof KINDS)[])] as const));
    const nodes = [...kinds].map(([id, kind]) => agent(id, { timeout: 60, on_fail: "skip", ...KINDS[kind].node }));
    if (r.chance(0.5)) nodes.push({ id: "gate", type: "gate", question: "go on?", options: ["yes"] });
    const at = leaving(t, Object.fromEntries([...kinds].flatMap(([id, kind]) => KINDS[kind].seats.map((seat, nth) => [`${id}#${String(nth)}`, seat]))), { LEFT_MS: r.pick(["0", "300"]) });
    const run = await at.start(nodes);
    const said: string[] = [[...kinds].join(" ")];
    const ended = new Set<string>();
    let isStopped = false;
    const isCut = ({ key }: Row): boolean => {
      const kind = KINDS[kinds.get(key.replace(/#.*/u, "")) ?? "ends"];
      return isStopped || ended.has(key) || ("isCut" in kind && kind.isCut(key));
    };
    /** Tells the run something, while its driver may die at any moment of it. */
    const tell = async (...args: readonly string[]): Promise<void> => {
      const dies = r.chance(0.5) ? r.int(600) : undefined;
      said.push(`${args[0] === "amend" ? "amend" : args.join(" ").replace(run, "")}${dies === undefined ? "" : `, its driver dies after ${String(dies)} ms`}`);
      if (dies !== undefined) setTimeout(() => { at.die(run); }, dies);
      const { code, out, stderr } = await at.weef(...args);
      assert.ok(code === 0 || code === 3, `${String(seed)}: ${said.join("; ")}: ${String(code)} ${stderr}${JSON.stringify(out)}`);
      if (code !== 0) return;
      isStopped = args[0] === "stop";
      const now = ((out.ended ?? []) as readonly { readonly step: string; readonly item?: number }[]).map(({ step, item = 0 }) => `${step}#${String(item)}`);
      for (const key of now) ended.add(key);
      const notes = [await at.notes(run), await at.notes(run, "--detail"), out.atWork ?? []] as const;
      for (const row of at.living()) {
        if (!isStopped && !now.includes(row.key)) continue;
        for (const names of notes) assert.ok((names as readonly Note[]).some(({ step, why }) => row.key.startsWith(`${step}#`) && why !== ""), `${String(seed)}: ${said.join("; ")}: ${row.key} is at work, and only this is named: ${JSON.stringify(notes)}`);
      }
    };
    for (let acts = 1 + r.int(4); acts > 0; acts -= 1) {
      await sleep(r.int(2500));
      const [id] = r.pick([...kinds]);
      const act = r.pick(["kill", "amend", "no", "works"] as const);
      if (act === "kill") await tell("kill", run, id);
      else if (act === "amend") await tell("amend", run, "--graph", at.graph(nodes.filter((node) => node["id"] !== id)), "--accept", "*");
      else { said.push(act); at.says(act === "no" ? "no" : undefined); }
    }
    if (r.chance(0.5)) await tell("stop", run);
    at.says();
    at.file("go.go", "");
    await at.weef("release", run, "gate", "yes");
    await at.weef("wait", run);
    // For a run that was over while the harness still refused.
    await at.ok("tick");
    await at.quiet(run);
    const now = `${String(seed)}: ${said.join("; ")}`;
    for (const row of at.left()) assert.equal(lives(row.pid), !isCut(row), `${now}: what ${row.key} left ${isCut(row) ? "lives" : "is gone"}`);
    assert.deepEqual(await at.notes(run), [], now);
  }));
});

test("a driver that dies as it has stored a kill leaves it to the next one, also when that comes days later and the agents have ended by themselves", async (t) => {
  const at = leaving(t, { "*": { waitsFor: "f", says: { ok: true }, leaves: 1 } });
  const run = await at.start([agent("f", { goal: "Do {item}.", fanout: { items: ["w", "x", "y", "z"] } })]);
  await until(() => at.left().length, (length) => length === 4);
  at.die(run);
  await at.quiet(run);
  // The next driver stops in front of its second commit, which stores the kill. Nobody is there to start another one then.
  const held = join(at.home, "held");
  void at.weefAs({ BUN_OPTIONS: `--preload ${DIES}`, WEEF_DIE_AT: "2", WEEF_DIE_AFTER: "1", WEEF_HELD: held }, "kill", run, "f");
  await until(() => existsSync(held), (is) => is);
  for (const { pid, args } of look().procs) if (args.includes("kill") && args.includes(run)) process.kill(pid, "SIGKILL");
  rmSync(held);
  await at.quiet(run);
  at.file("f.go", "");
  await at.agents(run);
  assert.equal(at.living().length, 4);
  for (const item of [0, 1, 2, 3]) at.ages(run, `f#${String(item)}/1`, 2 * DAY_MS);
  at.says("no");
  assert.deepEqual((await at.ok("tick")).started, [run]);
  await at.quiet(run);
  // That was the first try, and not the last.
  assert.deepEqual(await at.notes(run), [{ step: "f", why: "the harness refused to end it" }]);
  at.says();
  assert.deepEqual((await at.ok("tick")).started, [run]);
  await at.quiet(run);
  assert.deepEqual([(await at.ok("status", run)).steps.f.state, at.living().length, await at.notes(run)], ["failed", 0, []]);
});

test("an agent whose end was never stored, and that ends by itself meanwhile, keeps what each of its rounds left", async (t) => {
  const at = leaving(t, { "a#0": { calls: 1, waitsFor: "first", says: { wrong: true }, leaves: 1 } });
  // The ninth commit of the driver stores that the agent has reached its limit in its second round, and it dies in front of that.
  Object.assign(at.env, { BUN_OPTIONS: `--preload ${DIES}`, WEEF_DIE_AT: "9" });
  const run = await at.start([agent("a", { timeout: 6, schema: SCHEMA })]);
  Object.assign(at.env, { BUN_OPTIONS: "" });
  await at.has("a#0");
  at.file("script.json", { "a#0": { waitsFor: "a", says: { ok: true }, leaves: 1 } });
  at.file("first.go", "");
  await until(async () => at.left().length === 2 && driversOf(run).length === 0, (is) => is);
  assert.match((await at.notes(run))[0]?.why ?? "", /still being ended/u);
  at.file("a.go", "");
  await at.agents(run);
  assert.equal((await at.ok("wait", run)).status, "done");
  assert.deepEqual([at.living().length, await at.notes(run)], [2, []]);
});

test("an agent whose time limit was stored, and that ends by itself before weef has ended it, loses what it left", async (t) => {
  const at = leaving(t, { "a#0": { calls: 1, waitsFor: "a", says: { ok: true }, leaves: 1 } });
  Object.assign(at.env, { BUN_OPTIONS: `--preload ${DIES}`, WEEF_DIE_AT: "7", WEEF_DIE_AFTER: "1" });
  const run = await at.start([agent("a", { timeout: 1, retry: { transient: 0, bounded: 1 } })]);
  Object.assign(at.env, { BUN_OPTIONS: "" });
  await until(async () => at.left().length === 1 && driversOf(run).length === 0, (is) => is);
  const { a } = (await at.ok("status", run)).steps;
  assert.ok(a.retryAtMs !== undefined, JSON.stringify(a));
  at.file("script.json", { "a#0": ENDS });
  at.file("a.go", "");
  await at.agents(run);
  assert.equal((await at.ok("wait", run)).status, "done");
  assert.deepEqual([at.left().map(({ pid }) => lives(pid)), await at.notes(run)], [[false, true], []]);
});

for (const key of ["a#0", "a#0@1"]) test(`a kill that is told together with the end of a round ends what its agent left, which is asked as ${key}`, async (t) => {
  const at = leaving(t, { "a#0": WAITS, [key]: { waitsFor: "a", exit: 1, leaves: 1 } });
  const steps = (goal: object) => [agent("a", { ...goal, retry: { transient: 1, bounded: 0 } })];
  const run = await at.start(steps({}));
  await at.has("a#0");
  if (key !== "a#0") await at.ok("amend", run, "--graph", at.graph(steps({ goal: "Another." })), "--accept", "*");
  await at.has(key);
  at.die(run);
  at.file("a.go", "");
  await at.agents(run);
  assert.deepEqual((await at.ok("kill", run, "a")).ended, [{ step: "a" }]);
  assert.deepEqual([at.living().length, await at.notes(run)], [0, []]);
});

test("a kill of a fan-out leaves alone what an item left that had ended by itself, also when both are told together", async (t) => {
  const at = leaving(t, { "f#0": { waitsFor: "x", says: { ok: true }, leaves: 1 }, "f#1": WAITS });
  const run = await at.start([agent("f", { goal: "Do {item}.", fanout: { items: ["x", "y"] } })]);
  await Promise.all([at.has("f#0"), at.has("f#1")]);
  at.die(run);
  await at.quiet(run);
  at.file("x.go", "");
  await until(() => look().allIn(join(at.home, "runs", run, "rounds", encodeURIComponent("f#0/1"))), (agents) => agents.length === 0);
  assert.deepEqual((await at.ok("kill", run, "f")).ended, [{ step: "f", item: 1 }]);
  assert.deepEqual([at.living().map(({ key }) => key), await at.notes(run)], [["f#0"], []]);
});

test("a stop waits for its agents to go before it has ended what they left, which is one call for all of them", async (t) => {
  const steps = ["a", "b", "c", "d"];
  // Each goes on leaving one after the other.
  const at = leaving(t, { "*": { ...WAITS, leaves: 40 } }, { LEFT_MS: "300" });
  const run = await at.start(steps.map((id) => agent(id)));
  await Promise.all(steps.map((id) => at.has(`${id}#0`)));
  assert.equal((await at.ok("stop", run)).atWork, undefined);
  assert.deepEqual([at.living().length, at.asked().map((sessions) => sessions.length)], [0, [4]]);
});

test("a slow harness is asked for the agent at work first and then for the newest, and holds up no stop", async (t) => {
  const at = leaving(t, { "a#0": WAITS, "*": ENDS }, { LEFT_MS: "3500" });
  const steps = ["b", "c", "d", "e"];
  const run = await at.start([agent("a"), ...steps.map((id, nth) => agent(id, { after: steps.slice(Math.max(0, nth - 1), nth) }))]);
  await until(async () => (await at.ok("status", run)).steps.e.state, (state) => state === "done");
  const began = Date.now();
  const { atWork } = await at.ok("stop", run);
  assert.ok(Date.now() - began < 20_000, `the stop took ${String(Date.now() - began)} ms`);
  assert.deepEqual(at.living().map(({ key }) => key), ["b#0", "c#0", "d#0"]);
  assert.deepEqual((atWork as readonly Note[]).map(({ step, why }) => [step, why]).sort(), ["b", "c", "d"].map((id) => [id, "the harness did not get to it"]));
});

test("a harness that never answers, or not for a session, is named with every step, and no driver stays for it", async (t) => {
  await Promise.all((["hang", "nothing"] as const).map(async (says) => {
    const at = leaving(t, { "a#0": WAITS, "b#0": ENDS });
    at.says(says);
    const run = await at.start([agent("a"), agent("b")]);
    await Promise.all([at.has("a#0"), until(async () => (await at.ok("status", run)).steps.b.state, (state) => state === "done")]);
    const began = Date.now();
    const { atWork } = await at.ok("stop", run);
    assert.ok(Date.now() - began < 20_000, `the stop took ${String(Date.now() - began)} ms`);
    const why = says === "hang" ? "the harness did not answer in 10 seconds" : "the harness gave no answer";
    assert.deepEqual([...atWork as readonly Note[]].sort((one, other) => one.step.localeCompare(other.step)), [{ step: "a", why }, { step: "b", why }]);
    assert.deepEqual(await at.notes(run), atWork);
    await at.quiet(run);
  }));
});

test("an agent that was cut off at its time limit is asked again once what it left is gone, or after ten seconds", async (t) => {
  await Promise.all(([undefined, "hang"] as const).map(async (says) => {
    // Longer than the pause before the next try.
    const at = leaving(t, { "a#0": { ...WAITS, calls: 1 } }, { LEFT_MS: "7000" });
    at.says(says);
    const run = await at.start([agent("a", { timeout: 2, retry: { transient: 0, bounded: 1 } })]);
    await at.has("a#0");
    const [first] = at.left();
    const began = Date.now();
    at.file("script.json", { "a#0": ENDS });
    await until(async () => (await at.ok("status", run)).steps.a.retryAtMs, (retryAtMs) => retryAtMs !== undefined);
    await sleep(4000);
    await until(at.calls, (calls) => calls.length === 2);
    assert.equal(lives(first?.pid ?? 0), says === "hang", "the next prompt went out first");
    assert.ok(Date.now() - began < 20_000, `it was asked again after ${String(Date.now() - began)} ms`);
    at.says();
    assert.equal((await at.ok("wait", run)).status, "done");
    assert.deepEqual(at.living().map(({ pid }) => pid), at.left().slice(1).map(({ pid }) => pid), "what it left the second time is its own");
  }));
});

test("an end that was refused is tried again as its run ends, then by each tick for a day, and then given up", async (t) => {
  const at = leaving(t, { "a#0": WAITS, "b#0": { waitsFor: "b", says: { ok: true } } });
  const nodes = [agent("a", { timeout: 1, on_fail: "skip" }), agent("b")];
  const refused = async (): Promise<string> => {
    at.says("no");
    rmSync(join(at.home, "b.go"), { force: true });
    const run = await at.start(nodes);
    assert.match((await until(() => at.notes(run), ([note]) => note !== undefined && note.why !== "still being ended"))[0]?.why ?? "", /refused/u);
    return run;
  };
  const back = await refused();
  // A run may go on for days after it has cut an agent off, and its end is one more try.
  at.ages(back, "a#0/1", 2 * DAY_MS);
  at.says();
  at.file("b.go", "");
  await at.ok("wait", back);
  assert.deepEqual([at.living().length, await at.notes(back), (await at.ok("tick")).started], [0, [], []]);

  const run = await refused();
  at.file("b.go", "");
  await at.ok("wait", run);
  const calls = at.asked().length;
  assert.deepEqual((await at.ok("tick")).started, [run]);
  await at.quiet(run);
  assert.equal(at.asked().length, calls + 1);
  assert.deepEqual(await at.notes(run), [{ step: "a", why: "the harness refused to end it" }]);
  at.ages(run, "a#0/1", DAY_MS - 60_000);
  assert.deepEqual((await at.ok("tick")).started, [run]);
  await at.quiet(run);
  assert.deepEqual(await at.notes(run), [{ step: "a", why: "the harness refused to end it" }]);
  at.ages(run, "a#0/1", 60_000);
  // No driver could be made for it any more either.
  at.file("config.json", { harnesses: {}, seats: 0 });
  assert.deepEqual(await at.ok("tick"), { going: 0, started: [] });
  assert.match((await at.notes(run))[0]?.why ?? "", /given up.*may still run.*refused/u);
});

test("what a step left that was done days before the stop is tried for a day from the stop on", async (t) => {
  const at = leaving(t, { "a#0": ENDS, "b#0": WAITS, "post#0": { waitsFor: "post", says: { ok: true } } });
  // While its exit handler is at work the run is not over.
  const run = String((await at.ok("run", at.graph([agent("a"), agent("b"), agent("post")], { on_exit: "post" }))).run);
  await Promise.all([at.has("b#0"), until(async () => (await at.ok("status", run)).steps.a.state, (state) => state === "done")]);
  at.ages(run, "a#0/1", 2 * DAY_MS, true);
  writeFileSync(join(at.home, "background.jsonl"), at.left().map((row) => `${JSON.stringify(row.key === "a#0" ? { ...row, sinceMs: row.sinceMs - 2 * DAY_MS } : row)}\n`).join(""));
  at.says("no");
  const why = "the harness refused to end it";
  assert.deepEqual([...(await at.ok("stop", run)).atWork as readonly Note[]].sort((one, other) => one.step.localeCompare(other.step)), [{ step: "a", why }, { step: "b", why }]);
  at.file("post.go", "");
  await at.weef("wait", run);
  await at.quiet(run);
  at.says();
  assert.deepEqual((await at.ok("tick")).started, [run]);
  await at.quiet(run);
  assert.deepEqual([at.living().length, await at.notes(run)], [0, []]);
});

test("a run whose rounds cannot be read costs no other run its tick", async (t) => {
  const at = leaving(t, { "*": { waitsFor: "a", says: { ok: true } } });
  const [broken, lost] = [await at.start([agent("a")]), await at.start([agent("a")])];
  await until(() => at.calls().length, (length) => length === 2);
  at.die(lost);
  await at.quiet(lost);
  at.file("a.go", "");
  await at.ok("wait", broken);
  await at.quiet(broken);
  const rounds = join(at.home, "runs", broken, "rounds");
  renameSync(rounds, `${rounds}.away`);
  writeFileSync(rounds, "");
  assert.deepEqual((await at.ok("tick")).started, [lost]);
  assert.equal((await at.ok("status", broken)).status, "done");
});

test("an exit handler keeps what it left until it is through, and then only that is asked for", async (t) => {
  const at = leaving(t, { "a#0": ENDS, "b#0": WAITS, "post#0": { waitsFor: "post", says: { ok: true }, leaves: 1 } });
  const run = String((await at.ok("run", at.graph([agent("a"), agent("b"), agent("post")], { on_exit: "post" }))).run);
  await Promise.all([at.has("b#0"), until(async () => (await at.ok("status", run)).steps.a.state, (state) => state === "done")]);
  assert.equal((await at.ok("stop", run)).atWork, undefined);
  await at.has("post#0");
  assert.deepEqual(at.living().map(({ key }) => key), ["post#0"]);
  at.says("no");
  at.file("post.go", "");
  await at.weef("wait", run);
  assert.deepEqual((await at.notes(run)).map(({ step }) => step), ["post"]);
  assert.deepEqual(at.asked().map((sessions) => sessions.length), [2, 1]);
});

test("an agent that is cut off before it has named its session is ended in the one it was asked again in", async (t) => {
  const at = leaving(t, { "a#0": { calls: 1, says: { wrong: true }, leaves: 1, hangsAgain: true } });
  const run = await at.start([agent("a", { retry: { transient: 0, bounded: 1 }, schema: SCHEMA })]);
  await until(() => at.calls().length, (length) => length === 2);
  assert.equal((await at.ok("kill", run, "a")).atWork, undefined);
  assert.equal(at.living().length, 0);
});
