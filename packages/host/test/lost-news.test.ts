import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { agent, box, client, driversOf, until } from "./support/box.ts";

const DIE = { BUN_OPTIONS: `--preload ${join(import.meta.dirname, "support/die-at-commit.mjs")}` };

test("a status of an interrupted run does not mark its end as read, and the driver that settles it tells the owner", async (t) => {
  const at = box({ "a#0": { says: { ok: true }, waitsFor: "a" } });
  const rowsOf = (run: string) => {
    const db = new DatabaseSync(join(at.home, "runs", run, "run.sqlite"), { timeout: 10_000 });
    try {
      return {
        settled: Number(db.prepare("SELECT settled FROM run").get()?.["settled"]),
        sent: db.prepare("SELECT notice FROM sent").all().map((row) => String(row["notice"])),
      };
    } finally {
      db.close();
    }
  };
  const made = await at.weefAs({ STANDIN_SESSION: "s1" }, "run", at.graph([agent("a")]), "--on", "standin");
  assert.equal(made.code, 0, made.stderr);
  const run = String(made.out.run);
  await until(() => at.calls().length, (n) => n >= 1);
  for (const pid of driversOf(run)) process.kill(pid, "SIGKILL");
  await until(() => driversOf(run), (list) => list.length === 0);
  at.file("a.go", "");
  await sleep(200);
  // The next driver saves the end and dies at that commit, before it leaves a mark.
  const died = await at.weefAs({ ...DIE, WEEF_DIE_AT: "2", WEEF_DIE_AFTER: "1" }, "drive", "--run", run);
  assert.equal(died.code, null, `the driver did not die at the end save: ${died.stderr}`);
  assert.deepEqual(rowsOf(run), { settled: 0, sent: [] });

  const mcp = await client(t, at.env);
  t.after(() => mcp.close());
  const shown = await mcp.weef({ action: "status", run });
  assert.equal(shown.status, "interrupted");
  assert.equal(shown.why, "done");
  assert.equal(shown.news, undefined);
  assert.deepEqual(rowsOf(run).sent.filter((id) => id.startsWith("end@")), [], "the status marked the end as read");

  const ticked = await at.ok("tick");
  assert.ok(ticked.started.includes(run), JSON.stringify(ticked));
  await until(() => rowsOf(run).settled, (settled) => settled === 1 && driversOf(run).length === 0);
  const listed = await mcp.weef({ action: "list" });
  assert.match(listed.news ?? "", /The run is over: done/u);
  await mcp.close();
});
