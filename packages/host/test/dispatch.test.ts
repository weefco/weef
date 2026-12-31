import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { agent, box, until } from "./support/box.ts";

const report = [agent("a", { goal: "Report on {run.TOPIC}." })];
type Row = { readonly item: string; readonly state: string; readonly run?: string; readonly reason?: string; readonly errorType?: string };

test("each item gets a run, one that comes twice or again while its run is open starts nothing, and one whose run is over starts another", async () => {
  const at = box({ "*": { says: { ok: true }, waitsFor: "go" } });
  const file = at.graph(report);
  const values = ["--values-template", '{"TOPIC":"{item}"}'];
  const first = await at.ok("dispatch", file, "--items", '["rain","snow","rain",{"key":"wind","speed":9}]', ...values);
  const [rain, snow, again, wind] = first.rows as readonly Row[];
  assert.deepEqual(first, { dispatched: 4, admitted: 3, held: 1, refused: 0, rows: [
    { item: "rain", state: "admitted", run: rain?.run }, { item: "snow", state: "admitted", run: snow?.run },
    { item: "rain", state: "held", reason: "dedup", run: rain?.run, runState: "running" }, { item: "wind", state: "admitted", run: wind?.run },
  ] });
  assert.equal(again?.run, rain?.run);
  const second = await at.ok("dispatch", file, "--items", at.file("items.json", ["rain", "hail"]), ...values);
  const hail = (second.rows as readonly Row[])[1];
  assert.deepEqual(second, { dispatched: 2, admitted: 1, held: 1, refused: 0, rows: [
    { item: "rain", state: "held", reason: "dedup", run: rain?.run, runState: "running" }, { item: "hail", state: "admitted", run: hail?.run },
  ] });
  const lanes = Object.fromEntries(((await at.ok("list")).runs as readonly { readonly run: string; readonly laneKey: string }[]).map(({ run, laneKey }) => [run, laneKey]));
  assert.deepEqual(lanes, {
    [String(rain?.run)]: "dispatch-box-319b44c570a4", [String(snow?.run)]: "dispatch-box-a746222f09d8",
    [String(wind?.run)]: "dispatch-box-9b58e68145a7", [String(hail?.run)]: "dispatch-box-1f6639a8a51c",
  });
  writeFileSync(join(at.home, "go.go"), "");
  for (const [item, run] of [["rain", rain?.run], ["snow", snow?.run], ["wind", wind?.run], ["hail", hail?.run]] as const) {
    await at.ok("wait", String(run));
    const asked = at.calls().filter((call) => call.run === run).map(({ prompt }) => prompt).join("");
    assert.match(asked, new RegExp(`Report on ${item}\\.`, "u"));
  }
  const [later] = (await at.ok("dispatch", file, "--items", '["rain"]', ...values)).rows as readonly Row[];
  assert.deepEqual([later?.state, later?.run === rain?.run], ["admitted", false]);
  await at.ok("wait", String(later?.run));
});

test("two graphs with names of their own do not share the lane of an item, however alike the names are", async () => {
  const at = box({ "*": { says: { ok: true }, waitsFor: "go" } });
  const send = async (name: string): Promise<Row | undefined> => ((await at.ok("dispatch", at.graph([agent("a")], { name }), "--items", '["rain"]')).rows as readonly Row[])[0];
  const [spaced, joined, again] = [await send("Report V1"), await send("ReportV1"), await send("Report V1")];
  writeFileSync(join(at.home, "go.go"), "");
  for (const run of at.runs()) await at.ok("wait", run);

  assert.deepEqual([spaced?.state, again?.reason, again?.run], ["admitted", "dedup", spaced?.run]);
  assert.deepEqual([joined?.state, joined?.reason], ["admitted", undefined], "the item of the second graph was taken for that of the first");
  assert.notEqual(joined?.run, spaced?.run);
});

test("an item that is refused has its reason and does not stop the others", async () => {
  const at = box();
  const file = at.graph(report);
  for (const items of ["[]", '"rain"', '{"key":"rain"}']) {
    const { code, out } = await at.weef("dispatch", file, "--items", items);
    assert.deepEqual([code, out.refused.errorType], [2, "dispatch_items"]);
  }
  assert.equal((await at.weef("dispatch", file)).out.refused.errorType, "dispatch_items");
  assert.equal((await at.weef("dispatch", file, "--items", "[1]", "--values-template", '"{item}"')).out.refused.errorType, "dispatch_template");
  assert.equal((await at.weef("dispatch", "--items", "[1]")).code, 2);
  assert.equal((await at.weef("dispatch", file, "--items", '["x"]', "--values", '{"TOPIC":"t"}')).code, 2, "values are not beside items");
  assert.equal((await at.weef("dispatch", file, "--items", '["x"]', "--lane-key", "k")).code, 2, "a lane is not beside items");

  const { code, out } = await at.weef("dispatch", file, "--items", '[{"key":"sun"},{"key":"wind","speed":"9"},{"key":"fog","values":"thick"}]', "--values-template", '{"TOPIC":"{item} at {item.speed}"}');
  const wind = (out.rows as readonly Row[])[1];
  assert.deepEqual([code, out], [3, { dispatched: 3, admitted: 1, held: 0, refused: 2, rows: [
    { item: "sun", state: "refused", reason: "dispatch_item_template: unknown item field 'speed'", errorType: "dispatch_item_template" },
    { item: "wind", state: "admitted", run: wind?.run },
    { item: "fog", state: "refused", reason: "dispatch_item: values must be an object", errorType: "dispatch_item" },
  ] }]);
  await at.ok("wait", String(wind?.run));
  assert.match(at.calls().filter((call) => call.run === wind?.run).map(({ prompt }) => prompt).join(""), /Report on wind at 9\./u);

  const broken = await at.weef("dispatch", at.graph([agent("a", { after: ["zzz"] })]), "--items", '["x"]');
  assert.deepEqual([broken.code, broken.out], [3, { dispatched: 1, admitted: 0, held: 0, refused: 1, rows: [
    { item: "x", state: "refused", reason: "graph invalid: node a: after: references unknown 'after': zzz", errorType: "graph_invalid" },
  ] }]);
  assert.equal(at.runs().length, 1);
});

test("a dispatch that is only to be judged starts nothing", async () => {
  const at = box();
  const asked = ["dispatch", at.graph(report), "--items", '["rain","snow"]', "--values-template", '{"TOPIC":"{item}"}'];
  const { out } = await at.weef(...asked, "--dry-run");
  assert.deepEqual(at.runs(), [], JSON.stringify(out));
  const { admitted, rows } = await at.ok(...asked);
  assert.equal(admitted, 2, "the same words without --dry-run start both");
  for (const { run } of rows as readonly Row[]) await at.ok("wait", String(run));
});

test("a graph with a command nobody has allowed is refused as a whole, and nothing starts", async () => {
  const at = box();
  const file = at.graph([{ id: "mark", type: "exec", argv: ["/bin/sh", "-c", "echo ran >> ../mark"] }]);
  const { code, out } = await at.weef("dispatch", file, "--items", '["x","y"]');
  assert.deepEqual([code, out.refused.errorType, at.runs()], [2, "exec_approval_required", []]);
  const [{ approve }] = out.refused.commands;
  const { admitted, rows } = await at.ok("dispatch", file, "--items", '["x","y"]', "--approve", approve);
  assert.equal(admitted, 2);
  for (const { run } of rows as readonly Row[]) await at.ok("wait", String(run));
});

test("a command that a value of its item makes another one is refused before any item has started", async () => {
  const at = box();
  await at.ok("save", "check", at.graph([{ id: "seen", type: "gate", wait: { every_s: 1, timeout_s: 20, until_argv: ["/bin/sh", "-c", "echo {run.WHO} >> ../mark"] } }]));
  const send = (items: string, ...more: readonly string[]) => at.weef("dispatch", "--from", "check", "--items", items, "--values-template", '{"WHO":"{item}"}', ...more);
  const idFor = async (items: string): Promise<string> => (await send(items)).out.refused.commands[0].approve;
  const [rain, snow] = [await idFor('["rain"]'), await idFor('["snow"]')];
  assert.notEqual(rain, snow);

  const { code, out } = await send('["rain","snow"]', "--approve", rain);
  assert.deepEqual([code, out.refused.errorType], [2, "exec_approval_required"]);
  assert.match(out.refused.error, /Nothing was written/u);
  assert.deepEqual(at.runs(), [], "the refusal says that nothing was written");

  const both = await send('["rain","snow"]', "--approve", `${rain},${snow}`);
  assert.deepEqual([both.code, both.out.admitted], [0, 2]);
  for (const { run } of both.out.rows as readonly Row[]) await at.ok("wait", String(run));
});

test("a saved graph is dispatched with the values, the name and the lane that an item has, and the team it carries", async () => {
  const at = box();
  await at.ok("save", "report", at.graph(report));
  const reply = await at.ok("dispatch", "--from", "report", "--team", "crew", "--items", '[{"key":"rain","name":"Rainy day","values":{"TOPIC":"much rain"}},{"b":[1,{"d":2,"c":3}],"a":1},7]', "--values-template", '{"TOPIC":"{item}"}');
  const runs = (reply.rows as readonly Row[]).map(({ run }) => String(run));
  for (const run of runs) await at.ok("wait", run);
  assert.deepEqual((reply.rows as readonly Row[]).map(({ item }) => item), ["rain", '{"a":1,"b":[1,{"c":3,"d":2}]}', "7"]);
  assert.deepEqual(runs.map((run) => /Report on (.*)\./u.exec(at.calls().filter((call) => call.run === run).map(({ prompt }) => prompt).join(""))?.[1]), ["much rain", '{"a":1,"b":[1,{"c":3,"d":2}]}', "7"]);
  const lines = (await at.ok("list")).runs as readonly { readonly run: string; readonly name: string; readonly laneKey: string; readonly team: string }[];
  const rain = lines.find(({ run }) => run === runs[0]);
  assert.deepEqual([rain?.name, rain?.team, rain?.laneKey], ["Rainy day", "crew", "crew/dispatch-report-319b44c570a4"]);

  const keyed = async (template: string): Promise<readonly (string | undefined)[]> => {
    const { out } = await at.weef("dispatch", "--from", "report", "--items", '[{"key":"x","crew":"night"},{"key":"x","crew":"night"}]', "--values-template", '{"TOPIC":"{item}"}', "--lane-key-template", template);
    const rows = out.rows as readonly Row[];
    for (const { run } of rows) if (run !== undefined) await at.ok("wait", run);
    return ((await at.ok("list")).runs as readonly { readonly run: string; readonly laneKey?: string }[]).filter(({ run }) => rows.some((row) => row.run === run)).map(({ laneKey }) => laneKey);
  };
  assert.deepEqual(await keyed("{item.crew}/{item}"), ["night/x"]);
  // No lane at all, so the same item starts two.
  assert.deepEqual(await keyed(""), [undefined, undefined]);
  assert.deepEqual(await keyed("{item.none}"), []);
});

test("an item waits while the pool has no seat free, and starts nothing", async () => {
  const at = box({ "*": { says: { ok: true }, waitsFor: "go" } }, { seats: 4 });
  const filler = await at.start(["x1", "x2", "x3", "x4"].map((id) => agent(id)), "--concurrency", "8");
  await until(() => at.calls(), (all) => all.length === 4);
  const file = at.graph([agent("a")]);
  const seats = { live: 4, cap: 4 };
  assert.deepEqual(await at.ok("dispatch", file, "--items", '["x","y"]'), { dispatched: 2, admitted: 0, held: 2, refused: 0, rows: [
    { item: "x", state: "held", reason: "seat-wait", seats }, { item: "y", state: "held", reason: "seat-wait", seats },
  ] });
  assert.deepEqual(at.runs(), [filler]);
  writeFileSync(join(at.home, "go.go"), "");
  await at.ok("wait", filler);
  const { admitted, rows } = await at.ok("dispatch", file, "--items", '["x","y"]');
  assert.equal(admitted, 2);
  for (const { run } of rows as readonly Row[]) await at.ok("wait", String(run));
});

test("a graph that is broken or that nobody has allowed is refused also while the pool has no seat free", async () => {
  const at = box({ "*": { says: { ok: true }, waitsFor: "go" } }, { seats: 1 });
  const filler = await at.start([agent("x")]);
  await until(() => at.calls(), ({ length }) => length === 1);
  const broken = await at.weef("dispatch", at.graph([agent("a", { after: ["zzz"] })]), "--items", '["rain"]');
  const command = await at.weef("dispatch", at.graph([{ id: "mark", type: "exec", argv: ["/bin/echo"] }]), "--items", '["rain"]');
  const sound = await at.weef("dispatch", at.graph([agent("a")]), "--items", '["rain"]');
  writeFileSync(join(at.home, "go.go"), "");
  await at.ok("wait", filler);

  assert.deepEqual([sound.code, sound.out.rows[0].reason, at.runs()], [0, "seat-wait", [filler]], "the pool was not full");
  const [row] = broken.out.rows as readonly Row[];
  assert.deepEqual([broken.code, row?.state, row?.errorType ?? row?.reason], [3, "refused", "graph_invalid"]);
  assert.deepEqual([command.code, command.out.refused?.errorType ?? command.out.rows[0].reason], [2, "exec_approval_required"]);
});

test("a pool that a killed driver left empty has every seat free, and an unused lane is refused as lane_unused", async () => {
  const at = box({ "a#0": { says: { ok: true } } }, { seats: 2 });
  mkdirSync(at.home, { recursive: true });
  writeFileSync(join(at.home, "seats.sqlite"), "");
  const { admitted, rows } = await at.ok("dispatch", at.graph([agent("a")]), "--items", '["x"]');
  assert.equal(admitted, 1);
  await at.ok("wait", String((rows as readonly Row[])[0]?.run));

  const unused = await at.weef("status", "--lane-key", "nobody");
  assert.deepEqual([unused.code, unused.out.refused.errorType], [2, "lane_unused"]);

  // `run` takes the team too, and a team is 1 to 64 characters.
  const file = at.graph([agent("a")]);
  const { run } = await at.ok("run", file, "--team", "crew");
  await at.ok("wait", run);
  assert.equal(((await at.ok("list")).runs as readonly { readonly run: string; readonly team?: string }[]).find((one) => one.run === run)?.team, "crew");
  assert.equal((await at.weef("run", file, "--team", "x".repeat(65))).code, 2);
  assert.equal((await at.weef("run", file, "--team", " ")).code, 2);
});

test("the number 7 and the text \"7\" are two items, each with a run of its own", async () => {
  const at = box({ "*": { says: { ok: true }, waitsFor: "go" } });
  const file = at.graph(report);
  const out = await at.ok("dispatch", file, "--items", '[7,"7"]', "--values-template", '{"TOPIC":"{item}"}');
  const rows = out.rows as readonly Row[];
  assert.deepEqual([out.dispatched, out.admitted, out.held, out.refused], [2, 2, 0, 0]);
  assert.deepEqual(rows.map(({ state }) => state), ["admitted", "admitted"]);
  assert.equal(rows[0]?.run !== undefined && rows[0]?.run !== rows[1]?.run, true, "one run held both items");
  const lanes = ((await at.ok("list")).runs as readonly { readonly run: string; readonly laneKey: string }[]).map(({ laneKey }) => laneKey).sort();
  assert.equal(new Set(lanes).size, 2);
  writeFileSync(join(at.home, "go.go"), "");
  for (const { run } of rows) await at.ok("wait", String(run));
});

test("an object finds the run of its lane whatever weef started that, so what its lane is called does not change", async () => {
  const at = box();
  const { rows } = await at.ok("dispatch", at.graph(report), "--items", '[{"b":2,"a":1}]', "--values-template", '{"TOPIC":"{item.b}"}');
  await at.ok("wait", String((rows as readonly Row[])[0]?.run));
  const lanes = ((await at.ok("list")).runs as readonly { readonly laneKey: string }[]).map(({ laneKey }) => laneKey);
  assert.deepEqual(lanes, ["dispatch-box-43258cff783f"]);
});

test("a value named __proto__ is given to the run, from the template and from the values of an item", async () => {
  const at = box();
  const file = at.graph([agent("a", { goal: "Report on {run.__proto__}." })]);
  const first = await at.ok("dispatch", file, "--items", '["x"]', "--values-template", '{"__proto__":"tpl"}');
  const second = await at.ok("dispatch", file, "--items", '[{"key":"z","values":{"__proto__":"item"}}]');
  for (const reply of [first, second]) for (const { run } of reply.rows as readonly Row[]) await at.ok("wait", String(run));
  const asked = (reply: typeof first): string => {
    const run = (reply.rows as readonly Row[])[0]?.run;
    return at.calls().filter((call) => call.run === run).map(({ prompt }) => prompt).join("");
  };
  assert.match(asked(first), /Report on tpl\./u);
  assert.match(asked(second), /Report on item\./u);
});

test("an item whose run is already going is told which run holds its lane, also when every seat is taken", async () => {
  const at = box({ "*": { says: { ok: true }, waitsFor: "go" } }, { seats: 2 });
  const file = at.graph(report);
  const values = ["--values-template", '{"TOPIC":"{item}"}'];
  await at.ok("dispatch", file, "--items", '["filler"]', ...values);
  await until(at.calls, (all) => all.length === 1);
  const rain = ((await at.ok("dispatch", file, "--items", '["rain"]', ...values)).rows as readonly Row[])[0];
  await until(at.calls, (all) => all.length === 2);
  const again = await at.ok("dispatch", file, "--items", '["rain"]', ...values);
  assert.deepEqual(again.rows, [{ item: "rain", state: "held", reason: "dedup", run: rain?.run, runState: "running" }]);
  writeFileSync(join(at.home, "go.go"), "");
  for (const { run } of ((await at.ok("list")).runs as readonly { readonly run: string }[])) await at.ok("wait", run);
});
