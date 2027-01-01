// What an agent left in the background of its session, and the turn that it is in: the gateway ends them when weef cuts the agent off or
// stops the run, or the reply and `status` name the step and say why not. What somebody went on with in the session, or has in any other,
// lives on.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import hermes from "../src/index.ts";
import { agent, home, verdict } from "./home.ts";
import { logOf, lives, waits } from "./support.ts";
import { standinGateway } from "./standin/gateway.ts";

type Note = { readonly step: string; readonly why: string };

async function leaving(t: TestContext, nodes: readonly object[], agents: Readonly<Record<string, unknown>>) {
  const at = home(nodes, agents);
  const gateway = standinGateway(at.script, at.dir);
  await gateway.up();
  t.after(() => {
    gateway.down();
    for (const { pid } of gateway.left) try { process.kill(-pid, "SIGKILL"); } catch { /* It is gone. */ }
  });
  return {
    ...at, gateway,
    sessionOf: (id: string): string => logOf(at.script).find(({ key }) => key === `${id}#0`)?.session ?? assert.fail(`${id} was never started`),
    stop: async (run: string): Promise<readonly Note[]> => {
      const { code, no, out } = await at.say("stop", run);
      assert.equal(code, 0, no);
      assert.deepEqual((await at.say("status", run)).out["atWork"], out["atWork"]);
      return (out["atWork"] ?? []) as readonly Note[];
    },
  };
}
/** What was killed a moment ago may have yet to go. */
async function areGone(...pids: readonly number[]): Promise<void> {
  for (let tries = 0; pids.some(lives); tries += 1) { assert.ok(tries < 40, "it lives"); await sleep(25); }
}

test("a stop ends what its agents left in all of their sessions, and nothing that somebody started later or elsewhere", async (t) => {
  const at = await leaving(t, [agent("a"), agent("b")], { a: waits("a"), b: waits("b") });
  const run = await at.start();
  await at.starts(2);
  at.gateway.chat("local-mine", false);
  const mine = [at.gateway.leave(at.sessionOf("a")), at.gateway.leave(at.sessionOf("b"))];
  const other = at.gateway.leave("local-mine");
  at.letGo("a");
  await at.until(run, ({ a }) => a?.state === "done");
  assert.deepEqual(at.gateway.calls, [], "the gateway was asked for a step that ended by itself");
  await sleep(1500);
  const server = at.gateway.leave(at.sessionOf("a"));
  assert.deepEqual(await at.stop(run), []);
  await areGone(...mine.map(({ pid }) => pid));
  assert.ok(lives(other.pid) && lives(server.pid));
});

test("the turn of an agent that somebody looks at is ended too, with all that it starts until it is over", async (t) => {
  const at = await leaving(t, [agent("a")], { a: waits("a") });
  const run = await at.start();
  await at.starts(1);
  const session = at.sessionOf("a");
  at.gateway.chat(session, true, Date.now());
  const turn = setInterval(() => { if (at.gateway.isRunning(session)) at.gateway.leave(session); }, 50);
  t.after(() => { clearInterval(turn); });
  await sleep(200);
  assert.deepEqual(await at.stop(run), []);
  await sleep(500);
  assert.ok(at.gateway.left.size > 3 && !at.gateway.isRunning(session));
  await areGone(...[...at.gateway.left].map(({ pid }) => pid));
});

test("what an agent left is ended by a later try, and the turn in which it was asked again is left alone", async (t) => {
  const at = await leaving(t, [agent("a", { timeout: 2, retry: { transient: 0, bounded: 1 } }), agent("b")], { a: [waits("a"), waits("a")], b: waits("b") });
  const run = await at.start();
  await at.starts(2);
  const first = at.gateway.leave(at.sessionOf("a"));
  at.gateway.refuse("process.kill", "denied");
  while ((await at.starts(3)).length < 3);
  const second = at.gateway.leave(at.sessionOf("a"));
  at.gateway.refuse("process.kill", undefined);
  assert.equal((await at.say("kill", run, "b")).code, 0);
  await areGone(first.pid);
  assert.ok(lives(second.pid) && at.gateway.isRunning(at.sessionOf("a")) && !at.gateway.calls.includes("session.interrupt"));
});

test("a gateway that is away, refuses, or hangs half way holds up no stop, and the steps that it did not get to are named", async (t) => {
  await Promise.all((["away", "refuses", "hangs"] as const).map(async (what) => {
    const at = await leaving(t, [agent("a"), agent("b")], { a: waits("a"), b: waits("b") });
    // Finding the gateway takes two of the ten seconds.
    const slow = join(at.dir, "slow-hermes");
    writeFileSync(slow, `#!/bin/sh\n[ "$1" = gateway ] && sleep 2\nexec '${String(at.env["WEEF_HERMES_BIN"])}' "$@"\n`, { mode: 0o755 });
    Object.assign(at.env, { WEEF_HERMES_BIN: slow });
    const run = await at.start();
    await at.starts(2);
    const [a, b] = [at.gateway.leave(at.sessionOf("a")), at.gateway.leave(at.sessionOf("b"))];
    if (what === "away") at.gateway.down();
    if (what === "refuses") at.gateway.refuse("process.kill", "denied");
    if (what === "hangs") at.gateway.after = (method) => { at.gateway.slow = method === "process.kill"; };
    const began = Date.now();
    const notes = await at.stop(run);
    at.gateway.slow = false;
    assert.ok(Date.now() - began < 20_000, `the stop took ${String(Date.now() - began)} ms`);
    // The agent that was started last comes first.
    assert.deepEqual([lives(a.pid), lives(b.pid)], [true, what !== "hangs"]);
    assert.deepEqual(notes.map(({ step }) => step).sort(), what === "hangs" ? ["a"] : ["a", "b"]);
    for (const { why } of notes) assert.match(why, { away: /gateway absent|no gateway/iu, refuses: /^could not end 1 of its commands: proc_\w+ \(sleep 300\): denied$/u, hangs: /did not answer in 9 s/u }[what]);
  }));
});

test("a stop names only the step of a profile whose gateway is away", async (t) => {
  const at = await leaving(t, [agent("a"), agent("b", { profile: "work" })], { a: waits("a"), b: waits("b") });
  const profile = join(at.dir, "profiles", "work");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "config.yaml"), "");
  writeFileSync(join(profile, "workflow_team.json"), JSON.stringify({ accept_from: ["default"] }));
  const run = await at.start();
  await at.starts(2);
  const { pid } = at.gateway.leave(at.sessionOf("a"));
  assert.deepEqual((await at.stop(run)).map(({ step }) => step), ["b"]);
  await areGone(pid);
  assert.equal(verdict(await at.status(run)), "stopped");
});

/** The adapter asked by itself, with what these sessions have from before this moment, or a second from now. */
function asking(t: TestContext, at: Awaited<ReturnType<typeof leaving>>) {
  for (const name of ["WEEF_HERMES_BIN", "WEEF_STANDIN"]) {
    const was = process.env[name];
    process.env[name] = String(at.env[name]);
    t.after(() => { if (was === undefined) delete process.env[name]; else process.env[name] = was; });
  }
  return (ids: readonly string[], beforeMs = Date.now() + 1000) => hermes.talk.endLeft(ids.map((id) => ({ id, home: at.dir, beforeMs })));
}

test("one command or session that cannot be ended keeps no other from it, and what is gone is no failure", async (t) => {
  const at = await leaving(t, [agent("a")], {});
  const endLeft = asking(t, at);
  const { gateway } = at;
  for (const id of ["old", "next", "two"]) gateway.chat(id, false);
  gateway.goesOn("old", "next");
  const [denied, gone] = [gateway.leave("next"), gateway.leave("next")];
  const undated = [gateway.leave("next", { started_epoch: null }), gateway.leave("next", { started_epoch: 0 })];
  const ended = [gateway.leave("next"), gateway.leave("two")];
  // Only the first is refused, and the second ends by itself between the list and the kill.
  gateway.refuse("process.kill", "denied");
  gateway.after = (method) => {
    if (method === "process.list") gateway.left.delete(gone);
    if (method === "process.kill") gateway.refuse("process.kill", undefined);
  };
  const answers = await endLeft(["old", "deleted", "two"]);
  process.kill(-gone.pid, "SIGKILL");
  await areGone(...ended.map(({ pid }) => pid));
  assert.ok([denied, ...undated].every(({ pid }) => lives(pid)));
  assert.deepEqual(answers.map(({ session }) => session), ["old", "deleted", "two"]);
  assert.match(answers[0]?.why ?? "", /^could not end 3 of its commands: proc_\w+ \(sleep 300\): denied; proc_\w+ \(sleep 300\): Hermes does not say when it was started.*; proc_/u);
  assert.deepEqual([answers[1]?.why, answers[2]?.why, gateway.clients()], [undefined, undefined, 1]);
});

test("somebody else's turn in the session of an agent goes on, and the agent's own is ended or named", async (t) => {
  const at = await leaving(t, [agent("a")], {});
  const endLeft = asking(t, at);
  const { gateway } = at;
  const beforeMs = Date.now() - 5000;
  gateway.chat("theirs", true, beforeMs + 1000);
  gateway.chat("undated", true);
  const before = { started_epoch: beforeMs / 1000 - 1 };
  const spared = [gateway.leave("theirs"), gateway.leave("undated")];
  const ended = [gateway.leave("theirs", before), gateway.leave("undated", before)];
  const answers = await endLeft(["theirs", "undated"], beforeMs);
  await areGone(...ended.map(({ pid }) => pid));
  assert.ok(spared.every(({ pid }) => lives(pid)) && gateway.isRunning("theirs") && gateway.isRunning("undated"));
  assert.ok(!gateway.calls.includes("session.interrupt"));
  assert.equal(answers[0]?.why, undefined);
  assert.match(answers[1]?.why ?? "", /^its turn goes on, and Hermes does not say when that began/u);

  for (const [no, why] of [["stale_generation", undefined], ["denied", "its turn goes on: the gateway refused session.interrupt: denied"]] as const) {
    gateway.chat(no, true, beforeMs - 1000);
    gateway.refuse("session.interrupt", no);
    // The gateway hung for a while, and its turn went on.
    const late = gateway.leave(no);
    assert.deepEqual(await endLeft([no], beforeMs), [{ session: no, ...(why === undefined ? {} : { why }) }]);
    await areGone(late.pid);
  }
  gateway.refuse("session.interrupt", undefined);

  // Somebody had written to it, and their turn begins as its own is over.
  gateway.chat("next", true, beforeMs - 1000);
  const own = gateway.leave("next");
  let next: number | undefined;
  gateway.after = (method) => {
    if (method !== "session.interrupt") return;
    gateway.chat("next", false);
    gateway.chat("next", true, Date.now());
    setTimeout(() => { next = gateway.leave("next").pid; }, 20);
  };
  assert.deepEqual(await endLeft(["next"]), [{ session: "next" }]);
  await areGone(own.pid);
  await sleep(500);
  assert.ok(lives(next ?? 0) && gateway.isRunning("next"));
});
