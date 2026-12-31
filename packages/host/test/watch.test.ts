import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { runsRoot, watchRuns } from "../src/watch.ts";
import { agent, box, driversOf, until } from "./support/box.ts";

const before = process.env["WEEF_HOME"];
after(() => { if (before === undefined) delete process.env["WEEF_HOME"]; else process.env["WEEF_HOME"] = before; });

test("a run looks the same until something has changed, also once its driver has left and when it is over", async () => {
  const at = box({ "a#0": { says: { n: 1 }, waitsFor: "a" } });
  process.env["WEEF_HOME"] = at.home;
  const watch = watchRuns();
  assert.deepEqual([watch.ids(), watch.look("none"), watch.rounds("none")], [[], undefined, []]);
  const run = String((await at.weef("run", at.graph([agent("a"), { id: "go", type: "gate", question: "Go?", options: ["yes"], after: ["a"] }]))).out.run);
  assert.deepEqual([watch.ids(), existsSync(join(runsRoot(), run))], [[run], true]);
  const look = () => { const now = watch.look(run); assert.ok(now); return now; };
  const stateOf = (step: string) => look().read().status.view.steps.find(({ id }) => id === step)?.state;

  await until(() => stateOf("a"), (state) => state === "running");
  const [round] = await until(() => watch.rounds(run), ({ length }) => length === 1);
  assert.deepEqual([round?.key, round?.nth, round?.isOver], ["a#0", 1, false]);
  assert.match(readFileSync(round?.asked ?? "", "utf8"), /\S/u);
  const working = look();
  assert.equal(look().mark, working.mark);
  assert.equal(look().read(), working.read(), "nothing is read twice");

  at.file("a.go", "");
  await until(() => stateOf("go"), (state) => state === "asking");
  assert.notEqual(look().mark, working.mark);
  assert.equal(watch.rounds(run)[0]?.isOver, true);
  await until(() => driversOf(run), ({ length }) => length === 0);
  const held = look();
  assert.deepEqual([held.read().status.driven, held.read().status.state], [false, "held"]);

  await at.weef("release", run, "go", "yes");
  await until(() => look().read().status.state, (state) => state === "over");
  await until(() => driversOf(run), ({ length }) => length === 0);
  await until(() => existsSync(join(at.home, "runs", run, "run.sqlite-wal")), (is) => !is);
  const over = look();
  assert.equal(over.read().document.launch.graph["name"], "box");
  assert.equal(look().mark, over.mark, "reading it does not make it new");

  rmSync(join(at.home, "runs", run), { recursive: true });
  assert.deepEqual([watch.look(run), watch.ids()], [undefined, []]);
});

test("one store that is broken keeps no other from being looked at", async () => {
  const at = box({ "*": { says: {} } });
  process.env["WEEF_HOME"] = at.home;
  const [good, bad] = [String((await at.weef("run", at.graph([agent("a")]))).out.run), String((await at.weef("run", at.graph([agent("a")]))).out.run)];
  for (const run of [good, bad]) { await at.weef("wait", run); await until(() => driversOf(run), ({ length }) => length === 0); }
  writeFileSync(join(at.home, "runs", bad, "run.sqlite"), "no database");
  const watch = watchRuns();
  assert.throws(() => watch.look(bad)?.read());
  assert.equal(watch.look(good)?.read().status.view.state, "over");
  assert.equal(watch.look(good)?.read().status.about.harness, "standin");
});
