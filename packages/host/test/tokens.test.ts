import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { agent, box, until } from "./support/box.ts";

const schema = { type: "object", required: ["n"], properties: { n: { type: "integer" } } };

/** The tokens that stand in the printed stdout of the rounds of a run by now. */
const printed = (home: string, run: string): number => {
  const root = join(home, "runs", run, "rounds");
  if (!existsSync(root)) return 0;
  return readdirSync(root).flatMap((name) => {
    const stdout = join(root, name, "stdout");
    return existsSync(stdout) ? readFileSync(stdout, "utf8").split("\n").filter((line) => line.includes('"reply"')) : [];
  }).reduce((total, line) => total + Number((JSON.parse(line) as { readonly tokens?: number }).tokens ?? 0), 0);
};

test("after a retry the view has the tokens of both lives of a step, and the run has their sum, in status, wait and list", async () => {
  const at = box({ "a#0": { says: { n: 1 }, spends: 100 }, "b#0": { says: { wrong: 1 }, spends: 1800 } });
  const run = await at.start([agent("a"), agent("b", { after: ["a"], schema })]);
  const first = await at.weef("wait", run);
  assert.equal(first.code, 1, "the first life failed its schema");
  at.file("script.json", { "*": { says: { n: 2 }, spends: 100 } });
  assert.equal((await at.weef("retry", run)).code, 0);
  const last = await at.weef("wait", run);
  assert.equal(last.code, 0);
  assert.equal(last.out.status, "done");
  assert.equal(printed(at.home, run), 2000, "the rounds on disk add up to 2000");

  const detail = await at.ok("status", run, "--detail");
  const sums = detail.view.steps.map((step: { readonly id: string; readonly spend?: number }) => [step.id, step.spend]);
  assert.deepEqual(sums, [["a", 100], ["b", 1900]]);
  assert.equal(detail.view.spend, 2000);
  assert.equal((await at.ok("status", run)).spend, 2000);
  assert.equal(last.out.spend, 2000);
  const row = (await at.ok("list")).runs.find((one: { readonly run: string }) => one.run === run);
  assert.equal(row?.spend, 2000);
});

test("a stopped agent keeps what it used, in its step and in the run", async () => {
  const at = box({ "a#0": { says: { n: 1 }, spends: 40, holds: true } });
  const run = await at.start([agent("a")]);
  await until(() => printed(at.home, run), (tokens) => tokens === 40);
  assert.equal((await at.weef("stop", run)).code, 0);
  const { out } = await at.weef("wait", run);
  assert.equal(out.status, "stopped");
  const detail = await at.ok("status", run, "--detail");
  assert.deepEqual(detail.view.steps.map((step: { readonly id: string; readonly spend?: number }) => [step.id, step.spend]), [["a", 40]]);
  assert.equal(detail.view.spend, 40);
  assert.equal((await at.ok("status", run)).spend, 40);
  assert.equal(out.spend, 40);
  const row = (await at.ok("list")).runs.find((one: { readonly run: string }) => one.run === run);
  assert.equal(row?.spend, 40);
});

test("a run that metered nothing prints no sum", async () => {
  const at = box({ "a#0": { says: { ok: true } } });
  const run = await at.start([agent("a")]);
  const { out, code } = await at.weef("wait", run);
  assert.deepEqual([code, out.status, "spend" in out], [0, "done", false]);
  const detail = await at.ok("status", run, "--detail");
  assert.deepEqual(["spend" in detail.view, "spend" in detail.view.steps[0]], [false, false]);
  assert.deepEqual("spend" in (await at.ok("status", run)), false);
  const row = (await at.ok("list")).runs.find((one: { readonly run: string }) => one.run === run);
  assert.equal(row !== undefined && "spend" in row, false);
});
