import assert from "node:assert/strict";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { box, driversOf, until } from "./support/box.ts";

type Reply = { readonly runs: readonly { readonly run: string; readonly status?: string; readonly unreadable?: string }[]; readonly more: number };

test("list shows the newest runs, and of the older ones those that are not over or cannot be read, and says how many there are more", async () => {
  const at = box();
  const held = await at.start([{ id: "go", type: "gate", question: "Go?", options: ["yes", "no"] }]);
  assert.equal((await at.ok("wait", held)).status, "held");
  const done = await at.start([{ id: "says", type: "echo", output: "one" }]);
  assert.equal((await at.ok("wait", done)).status, "done");
  for (const run of [held, done]) await until(() => driversOf(run), (drivers) => drivers.length === 0);
  // Names sort by the time of the start: five that are over, and before them one that asks, one that is broken and one over.
  const as = (from: string, name: string): string => { cpSync(join(at.home, "runs", from), join(at.home, "runs", name), { recursive: true }); return name; };
  const older = [as(held, "20250101-000003-asks-000000"), as(done, "20250101-000002-broken-000000"), as(done, "20250101-000001-over-000000")];
  writeFileSync(join(at.home, "runs", older[1] as string, "run.sqlite"), "no database");
  for (const nth of [1, 2, 3]) as(done, `2099010${String(nth)}-000000-over-000000`);

  const listed = async (...limit: readonly string[]): Promise<Reply> => (await at.ok("list", ...limit)) as Reply;
  const all = await listed();
  assert.deepEqual([all.runs.length, all.more], [8, 0]);
  const short = await listed("--limit", "2");
  assert.deepEqual(short.runs.slice(0, 2).map(({ run }) => run), ["20990103-000000-over-000000", "20990102-000000-over-000000"]);
  assert.deepEqual(short.runs.slice(2).map(({ run, status, unreadable }) => [run, status, unreadable !== undefined]), [[held, "held", false], [older[0], "held", false], [older[1], undefined, true]]);
  assert.equal(short.more, 3);
  assert.equal((await listed("--limit", "0")).more, 5);
  for (const wrong of ["some", "-1", "2.5", "", "1e2"]) {
    const { code, out } = await at.weef("list", `--limit=${wrong}`);
    assert.deepEqual([code, JSON.stringify(out).includes("a whole number, 0 or more")], [2, true], `--limit=${wrong}: ${JSON.stringify(out)}`);
  }
  assert.deepEqual(await at.ok("tick"), { going: 0, started: [] });

  // Without a limit it is fifty: one that failed long ago is counted then, and not shown.
  for (let nth = 10; nth < 60; nth += 1) as(done, `20990201-0000${String(nth)}-over-000000`);
  const usual = await listed();
  assert.deepEqual([usual.runs.length, usual.more], [53, 5]);
});
