import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { steerStep } from "../src/steer.ts";
import { agent, box, CLI, client, driversOf, looking, until, type Said } from "./support/box.ts";

/** Every row of every table of a run's store, as the bytes it holds. */
function storeOf(home: string, run: string): unknown {
  const db = looking(join(home, "runs", run, "run.sqlite"));
  try {
    const rows = (table: string): readonly unknown[] => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all();
    return { run: rows("run"), about: rows("about"), command: rows("command"), sent: rows("sent"), text: rows("text"), had: rows("had"), allowed: rows("allowed") };
  } finally {
    db.close();
  }
}

/** Waits until no driver of the run is left, so its settling is not taken for a change a command made. */
async function quiet(run: string): Promise<void> {
  await until(() => driversOf(run), (pids) => pids.length === 0);
}

/** The goal of step `id` in the run's stored document. */
function goalIn(home: string, run: string, id: string): string | undefined {
  const db = looking(join(home, "runs", run, "run.sqlite"));
  try {
    const document = JSON.parse(String(db.prepare("SELECT document FROM run").get()?.["document"])) as {
      readonly launch: { readonly graph: { readonly nodes: readonly { readonly id?: string; readonly goal?: string }[] } };
    };
    return document.launch.graph.nodes.find((node) => node.id === id)?.goal;
  } finally {
    db.close();
  }
}

/** How many commands are in the run's queue. */
function queued(home: string, run: string): number {
  const db = looking(join(home, "runs", run, "run.sqlite"));
  try {
    return Number(db.prepare("SELECT COUNT(*) AS n FROM command").get()?.["n"]);
  } finally {
    db.close();
  }
}

test("status and wait show the revision, and a command answers with the one it left", async () => {
  const at = box();
  const run = await at.start([agent("a")]);
  assert.deepEqual([(await at.ok("status", run)).revision, (await at.ok("status", run, "--detail")).revision], [0, 0]);
  assert.equal((await at.ok("wait", run)).revision, 0);
  const next = at.file("next.json", { name: "box", nodes: [{ ...agent("a"), goal: "Do a another way." }] });
  const amended = await at.ok("amend", run, "--graph", next, "--accept", "*", "--revision", "0");
  assert.equal(amended.revision, 1);
  assert.deepEqual([(await at.ok("status", run)).revision, (await at.ok("wait", run)).revision], [1, 1]);
});

test("the replies of amend, release, steer, kill and retry carry the revision, and stale ones name both numbers", async () => {
  const at = box();
  const nodes = [{ id: "go", type: "gate", question: "Go on?", options: ["yes", "no"] }, agent("a", { after: ["go"] })];
  const run = await at.start(nodes);
  assert.deepEqual([(await at.ok("wait", run)).status, (await at.ok("status", run)).revision], ["held", 0]);
  const steered = await at.ok("steer", "--revision", "0", run, "a", "fresh text");
  assert.equal(steered.revision, 0);
  const killed = await at.ok("kill", "--revision", "0", run, "a");
  assert.equal(killed.revision, 0);
  const next = at.file("next.json", { name: "box", nodes: [{ id: "go", type: "gate", question: "Go on?", options: ["yes", "no"] }, agent("a", { after: ["go"], goal: "Do a again." })] });
  assert.equal((await at.ok("amend", "--revision", "0", run, "--graph", next, "--accept", "*")).revision, 1);
  const released = await at.ok("release", "--revision", "1", run, "go", "yes");
  assert.equal(released.revision, 1);
  const done = await at.ok("wait", run);
  assert.equal(done.status, "done");

  const staleActions: readonly (readonly string[])[] = [
    ["amend", "--revision", "0", run, "--patch", JSON.stringify({ name: "late" }), "--accept", "*"],
    ["release", "--revision", "0", run, "go", "yes"],
    ["steer", "--revision", "0", run, "a", "late text"],
    ["kill", "--revision", "0", run, "a"],
    ["retry", "--revision", "0", run],
  ];
  for (const args of staleActions) {
    const stale = await at.weef(...args);
    assert.deepEqual([stale.code, stale.out.refused, stale.out.revision], [3, "stale_revision", 1], args[0]);
    assert.match(stale.out.why ?? "", /revision 1.*revision 0/u, args[0]);
  }
  // Retry: a failed run at revision 0, retried with the revision it saw, answers revision 1.
  const failing = box({ "a#0": { says: {}, refused: "error code: 400 - no" } });
  const failedRun = await failing.start([agent("a")]);
  assert.deepEqual([(await failing.weef("wait", failedRun)).out.status, (await failing.weef("wait", failedRun)).out.revision], ["failed", 0]);
  failing.file("script.json", { "*": { says: { ok: true } } });
  const retried = await failing.ok("retry", "--revision", "0", failedRun);
  assert.equal(retried.revision, 1);
  assert.equal((await failing.ok("wait", failedRun)).status, "done");
});

test("a command sent for an older revision is refused and changes nothing", async () => {
  const at = box();
  const nodes = [{ id: "go", type: "gate", question: "Go on?", options: ["yes", "no"] }, agent("a", { after: ["go"] })];
  const run = await at.start(nodes);
  const held = await at.ok("wait", run);
  assert.deepEqual([held.status, held.revision], ["held", 0]);
  const next = at.file("next.json", { name: "box", nodes: [{ id: "go", type: "gate", question: "Go on?", options: ["yes", "no"] }, agent("a", { after: ["go"], goal: "Do a again." })] });
  assert.equal((await at.ok("amend", run, "--graph", next, "--revision", "0")).revision, 1);

  const late = await at.weef("release", "--revision", "0", run, "go", "yes");
  assert.deepEqual([late.code, late.out.refused, late.out.revision, /revision 1/u.test(late.out.why)], [3, "stale_revision", 1, true]);
  assert.deepEqual([(await at.ok("status", run)).status, (await at.ok("status", run)).questions?.[0]?.gate], ["held", "go"]);

  await quiet(run);
  const untouched = storeOf(at.home, run);
  const stale = await at.weef("steer", "--revision", "0", run, "a", "STALE TEXT");
  assert.deepEqual([stale.code, stale.out.refused, stale.out.revision], [3, "stale_revision", 1]);
  assert.match(stale.out.why ?? "", /revision 1/u);
  assert.deepEqual(storeOf(at.home, run), untouched, "a stale steer wrote something");
  // Judged where it is stored, in the store's own transaction.
  const wasHome = process.env["WEEF_HOME"];
  process.env["WEEF_HOME"] = at.home;
  try {
    const judged = await Effect.runPromise(Effect.result(steerStep(run, "a", "STALE TEXT", 0)));
    assert.equal(Result.isFailure(judged) && judged.failure.type, "stale_revision");
    assert.deepEqual(Result.isFailure(judged) && judged.failure.more["revision"], 1);
  } finally {
    if (wasHome === undefined) delete process.env["WEEF_HOME"];
    else process.env["WEEF_HOME"] = wasHome;
  }
  assert.deepEqual(storeOf(at.home, run), untouched, "a stale steer judged in the store wrote something");
  const steered = await at.ok("steer", "--revision", "1", run, "a", "fresh text");
  assert.equal(steered.revision, 1);

  const settled = storeOf(at.home, run);
  const kill = await at.weef("kill", "--revision", "0", run, "a");
  assert.deepEqual([kill.code, kill.out.refused, kill.out.revision], [3, "stale_revision", 1]);
  assert.deepEqual(storeOf(at.home, run), settled, "a stale kill wrote something");

  const answered = await at.ok("release", "--revision", "1", run, "go", "yes");
  assert.equal(answered.revision, 1);
  const done = await at.ok("wait", run);
  assert.equal(done.status, "done");
  const prompt = at.calls().find(({ key }) => key.startsWith("a#"))?.prompt ?? "";
  assert.deepEqual([prompt.includes("fresh text"), prompt.includes("STALE TEXT")], [true, false]);
});

test("a stale amendment and a stale retry leave the graph and the failed steps as they were", async () => {
  const at = box({ "a#0": { says: {}, refused: "error code: 400 - no" } });
  const run = await at.start([agent("a")]);
  const failed = (await at.weef("wait", run)).out;
  assert.deepEqual([failed.status, failed.revision], ["failed", 0]);
  const next = at.file("next.json", { name: "box", nodes: [agent("a", { goal: "Do a another way." })] });
  const stale = await at.weef("amend", run, "--graph", next, "--accept", "*", "--revision", "5");
  assert.deepEqual([stale.code, stale.out.refused, stale.out.revision], [3, "stale_revision", 0]);
  assert.equal(goalIn(at.home, run, "a"), "Do a.");
  const retried = await at.weef("retry", run, "--revision", "5");
  assert.deepEqual([retried.code, retried.out.refused, retried.out.revision, (await at.ok("status", run)).status], [3, "stale_revision", 0, "failed"]);
  at.file("script.json", { "*": { says: { ok: true } } });
  assert.equal((await at.ok("retry", run, "--revision", "0")).revision, 1);
  assert.equal((await at.ok("wait", run)).status, "done");
});

test("two amendments sent at once with one revision: one wins, the other is refused stale", async () => {
  const at = box();
  const run = await at.start([{ id: "go", type: "gate", question: "Go on?", options: ["yes"] }, agent("a", { after: ["go"] })]);
  await at.ok("wait", run);
  const graph = (goal: string): string => at.file(`${goal}.json`, { name: "box", nodes: [{ id: "go", type: "gate", question: "Go on?", options: ["yes"] }, agent("a", { after: ["go"], goal })] });
  const [one, other] = await Promise.all([
    at.weef("amend", run, "--graph", graph("By A."), "--accept", "*", "--revision", "0"),
    at.weef("amend", run, "--graph", graph("By B."), "--accept", "*", "--revision", "0"),
  ]);
  const replies = [one, other];
  const won = replies.filter(({ code }) => code === 0);
  const lost = replies.filter(({ code }) => code === 3);
  assert.deepEqual([won.length, lost.length], [1, 1]);
  assert.deepEqual([won[0]?.out.revision, lost[0]?.out.refused, lost[0]?.out.revision], [1, "stale_revision", 1]);
  assert.match(lost[0]?.out.why ?? "", /revision 1/u);
  assert.equal(goalIn(at.home, run, "a"), won[0] === one ? "By A." : "By B.");
  assert.equal((await at.ok("status", run)).revision, 1);
});

test("the MCP tool and `ask` carry the revision as the command line does", async (t) => {
  const { env, home, ok } = box({ "a#0": { says: { ok: true } } });
  const { weef, close } = await client(t, env);
  const { run } = await weef({ action: "run", graph: { name: "box", nodes: [agent("a")] } });
  await weef({ action: "wait", run });
  // A reply may carry the news of the run that the call itself produced beside it.
  const said = (reply: any): any => reply.reply ?? reply;
  assert.equal(said(await weef({ action: "status", run })).revision, 0);
  const stale = said(await weef({ action: "amend", run, graph: { name: "box", nodes: [agent("a", { goal: "another" })] }, accept: ["*"], revision: 4 }));
  assert.deepEqual([stale.refused, stale.revision, /revision 0/u.test(stale.why ?? "")], ["stale_revision", 0, true]);
  const amended = said(await weef({ action: "amend", run, graph: { name: "box", nodes: [agent("a", { goal: "another" })] }, accept: ["*"], revision: 0 }));
  assert.equal(amended.revision, 1);
  // What takes no revision says so, and is not first asked for a run.
  assert.match(JSON.stringify(await weef({ action: "run", graph: { name: "box", nodes: [agent("a")] }, revision: 0 })), /run takes no revision/u);
  assert.match(JSON.stringify(await weef({ action: "amend", lane_key: "nobody", patch: { name: "x" }, revision: 0 })), /lane_unused/u);
  await close();
  const asked = spawnSync(process.execPath, [CLI, "ask"], {
    env, encoding: "utf8",
    input: JSON.stringify({ action: "amend", run, graph: { name: "box", nodes: [agent("a", { goal: "third" })] }, accept: ["*"], revision: 0 }),
  });
  const reply = JSON.parse(asked.stdout) as { readonly refused?: string; readonly revision?: number };
  assert.deepEqual([asked.status, reply.refused, reply.revision], [3, "stale_revision", 1]);
  assert.equal(goalIn(home, run, "a"), "another");
  assert.equal((await ok("status", run)).revision, 1);
});

test("the look before asks nobody for an approval, queues nothing and starts nothing", async () => {
  const at = box();
  const nodes = [{ id: "hold", type: "gate", question: "Go?", options: ["yes", "no"] }, agent("later", { after: ["hold"] })];
  const run = await at.start(nodes);
  await at.ok("wait", run);
  const exec = at.file("exec.json", { name: "box", nodes: [...nodes, { id: "extra", type: "exec", argv: ["/usr/bin/true"], after: ["hold"] }] });
  // A current command with an exec step asks for an approval, and stores no approval until it gets one.
  const offer = await at.weef("amend", "--revision", "0", run, "--graph", exec);
  assert.equal(offer.code, 2);
  assert.equal(offer.out.refused.errorType, "exec_approval_required");
  const approval = String(offer.out.refused.commands[0].approve);
  assert.equal((await at.ok("amend", "--revision", "0", run, "--patch", JSON.stringify({ name: "moved" }))).revision, 1);
  await quiet(run);
  const before = storeOf(at.home, run);
  const stale = await at.weef("amend", "--revision", "0", run, "--graph", exec, "--approve", approval);
  assert.deepEqual([stale.code, stale.out.refused, stale.out.revision], [3, "stale_revision", 1]);
  assert.deepEqual(storeOf(at.home, run), before, "a stale amendment wrote something or asked for an approval");
  // Asked for now, the exec plan still needs its own approval.
  const current = await at.weef("amend", "--revision", "1", run, "--graph", exec);
  assert.equal(current.code, 2);
  assert.equal(current.out.refused.errorType, "exec_approval_required");
});

test("a steer that passed the look before is judged in the store and loses to a change in between", async () => {
  const at = box();
  const nodes = [{ id: "go", type: "gate", question: "Go on?", options: ["yes", "no"] }, agent("a", { after: ["go"] })];
  const run = await at.start(nodes);
  await at.ok("wait", run);
  await quiet(run);
  const arrived = join(at.home, "arrived");
  const go = join(at.home, "go");
  const adapter = join(at.home, "slow-adapter.ts");
  writeFileSync(adapter, [
    `export { default } from ${JSON.stringify(join(import.meta.dirname, "support/standin-adapter.ts"))};`,
    `import { existsSync, writeFileSync } from "node:fs";`,
    `if (process.env["PAUSE_INSIDE"] === "1") {`,
    `  writeFileSync(${JSON.stringify(arrived)}, "1");`,
    `  const nap = new Int32Array(new SharedArrayBuffer(4));`,
    `  for (let i = 0; i < 500 && !existsSync(${JSON.stringify(go)}); i++) Atomics.wait(nap, 0, 0, 20);`,
    `}`,
  ].join("\n"));
  at.file("config.json", { harnesses: { standin: { module: adapter } }, seats: 0 });
  const steered = at.weefAs({ PAUSE_INSIDE: "1" }, "steer", "--owner", "standin:review", "--revision", "0", run, "a", "STALE TEXT");
  try {
    await until(() => existsSync(arrived), Boolean);
    const amended = await at.ok("amend", run, "--revision", "0", "--patch", JSON.stringify({ name: "moved" }));
    assert.equal(amended.revision, 1);
    await quiet(run);
  } finally {
    writeFileSync(go, "1");
  }
  const reply = await steered;
  assert.deepEqual([reply.code, reply.out.refused, reply.out.revision], [3, "stale_revision", 1]);
  const db = looking(join(at.home, "runs", run, "run.sqlite"));
  try {
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM text").get()?.["n"]), 0);
  } finally {
    db.close();
  }
  assert.equal((await at.ok("steer", "--revision", "1", run, "a", "fresh text")).revision, 1);
});

test("commands that passed the look before at one revision queue, and only the first change wins", async (t) => {
  const at = box();
  const nodes = [{ id: "go", type: "gate", question: "Go on?", options: ["yes", "no"] }, agent("a", { after: ["go"] })];
  const run = await at.start(nodes);
  await at.ok("wait", run);
  await quiet(run);
  const root = join(at.home, "runs", run);
  const db = new DatabaseSync(join(root, "run.sqlite"), { timeout: 10_000 });
  t.after(() => db.close());
  const lock = new DatabaseSync(join(root, "driver.sqlite"));
  lock.exec("BEGIN EXCLUSIVE");
  const pending: Promise<Said>[] = [];
  const waiting = (): readonly unknown[] => db.prepare("SELECT body FROM command ORDER BY nth").all();
  try {
    const calls: readonly (readonly string[])[] = [
      ["amend", run, "--patch", JSON.stringify({ name: "one" })],
      ["amend", run, "--patch", JSON.stringify({ name: "two" })],
      ["release", run, "go", "yes"],
      ["kill", run, "a"],
      ["retry", run],
    ];
    for (const args of calls) {
      pending.push(at.weef(args[0] as string, "--revision", "0", ...args.slice(1)));
      await until(waiting, (rows) => rows.length === pending.length);
    }
  } finally {
    lock.exec("ROLLBACK");
    lock.close();
  }
  const replies = await Promise.all(pending);
  assert.deepEqual(replies.map(({ code }) => code), [0, 3, 3, 3, 3]);
  for (const stale of replies.slice(1)) {
    assert.deepEqual([stale.out.refused, stale.out.revision, /revision 1.*revision 0/u.test(stale.out.why)], ["stale_revision", 1, true]);
  }
  const document = JSON.parse(String(db.prepare("SELECT document FROM run").get()?.["document"])) as {
    readonly launch: { readonly graph: { readonly name?: string } };
    readonly receipts: Readonly<Record<string, { readonly revision?: number }>>;
  };
  assert.equal(document.launch.graph.name, "one");
  assert.deepEqual(Object.values(document.receipts).map(({ revision }) => revision), [1, 1, 1, 1, 1]);
  assert.equal(waiting().length, 0);
  const held = await at.ok("status", run);
  assert.deepEqual([held.status, held.revision], ["held", 1]);
  assert.equal(at.calls().length, 0);
});

for (const moved of [false, true]) {
  test(`a lane key is read once: a release paused after the look before does not reach a new run (moved=${String(moved)})`, async () => {
    const at = box();
    const nodes = [{ id: "go", type: "gate", question: "Go on?", options: ["yes", "no"] }];
    const seen = join(at.home, "seen");
    const resume = join(at.home, "resume");
    const preload = join(at.home, "pause-after-look.mjs");
    writeFileSync(preload, [
      `import { DatabaseSync } from "node:sqlite";`,
      `import { existsSync, writeFileSync } from "node:fs";`,
      `const checked = new WeakSet();`,
      `const prepare = DatabaseSync.prototype.prepare;`,
      `const close = DatabaseSync.prototype.close;`,
      `DatabaseSync.prototype.prepare = function (sql, ...more) {`,
      `  if (sql === "SELECT document FROM run") checked.add(this);`,
      `  return prepare.call(this, sql, ...more);`,
      `};`,
      `DatabaseSync.prototype.close = function (...more) {`,
      `  const done = close.call(this, ...more);`,
      `  if (checked.has(this) && !existsSync(${JSON.stringify(seen)})) {`,
      `    writeFileSync(${JSON.stringify(seen)}, "checked");`,
      `    const nap = new Int32Array(new SharedArrayBuffer(4));`,
      `    for (let i = 0; i < 1500 && !existsSync(${JSON.stringify(resume)}); i++) Atomics.wait(nap, 0, 0, 20);`,
      `  }`,
      `  return done;`,
      `};`,
    ].join("\n"));
    const first = await at.start(nodes, "--lane-key", "review");
    await at.ok("wait", first);
    const paused = at.weefAs(
      { BUN_OPTIONS: `--preload ${preload}` },
      "release", "--lane-key", "review", "--revision", "0", "go", "yes",
    );
    let second = "";
    try {
      await until(() => existsSync(seen), Boolean);
      await at.ok("stop", first);
      second = await at.start(nodes, "--lane-key", "review");
      assert.notEqual(second, first);
      await at.ok("wait", second);
      if (moved) {
        const changed = await at.ok("amend", second, "--revision", "0", "--patch", JSON.stringify({ name: "moved" }));
        assert.equal(changed.revision, 1);
        await quiet(second);
      }
      const db = new DatabaseSync(join(at.home, "runs", second, "run.sqlite"), { timeout: 10_000 });
      try {
        db.exec("CREATE TABLE writes (n INTEGER); CREATE TRIGGER count_write AFTER INSERT ON command BEGIN INSERT INTO writes VALUES (1); END;");
      } finally {
        db.close();
      }
    } finally {
      writeFileSync(resume, "1");
    }
    const reply = await paused;
    assert.notEqual(reply.out.refused, "stale_revision", JSON.stringify(reply));
    const db = looking(join(at.home, "runs", second, "run.sqlite"));
    try {
      const inserted = Number(db.prepare("SELECT COUNT(*) AS n FROM writes").get()?.["n"]);
      assert.equal(inserted, 0, "a queue insert landed on the new run");
    } finally {
      db.close();
    }
    const status = await at.ok("status", second);
    assert.deepEqual([status.status, status.revision], ["held", moved ? 1 : 0]);
  });
}

test("a stale patch and a stale exec amendment are refused as stale before they are judged", async () => {
  const at = box();
  const nodes = [{ id: "hold", type: "gate", question: "Go?", options: ["yes", "no"] }, agent("later", { after: ["hold"] })];
  const run = await at.start(nodes);
  await at.ok("wait", run);
  const patch = JSON.stringify({ nodes: { later: { goal: "edited" } } });
  assert.equal((await at.weef("diff", run, "--patch", patch)).code, 0);
  const other = at.file("other.json", { name: "box", nodes: [{ id: "hold", type: "gate", question: "Go?", options: ["yes", "no"] }, agent("changed", { after: ["hold"] })] });
  assert.equal((await at.ok("amend", "--revision", "0", run, "--graph", other)).revision, 1);
  await quiet(run);
  const before = storeOf(at.home, run);
  const stale = await at.weef("amend", "--revision", "0", run, "--patch", patch);
  assert.deepEqual([stale.code, stale.out.refused, stale.out.revision, /revision 1/u.test(stale.out.why)], [3, "stale_revision", 1, true]);
  assert.deepEqual(storeOf(at.home, run), before, "a stale patch wrote something");
  const exec = at.file("exec.json", { name: "box", nodes: [{ id: "hold", type: "gate", question: "Go?", options: ["yes", "no"] }, { id: "extra", type: "exec", argv: ["/usr/bin/true"], after: ["hold"] }] });
  const asked = await at.weef("amend", "--revision", "0", run, "--graph", exec);
  assert.deepEqual([asked.code, asked.out.refused, asked.out.revision], [3, "stale_revision", 1]);
  assert.deepEqual(storeOf(at.home, run), before, "a stale exec amendment wrote something");
});

test("a stale kill on an interrupted run starts no driver, queues nothing and moves nothing", async () => {
  const at = box({ "a#0": { says: { n: 1 }, waitsFor: "finish" }, "*": { says: { n: 2 } } });
  const run = await at.start([agent("a"), agent("b", { after: ["a"] })]);
  try {
    await until(at.calls, (calls) => calls.length === 1);
    const amended = await at.ok("amend", "--revision", "0", run, "--patch", JSON.stringify({ name: "other" }));
    assert.equal(amended.revision, 1);
    const pids = driversOf(run);
    assert.equal(pids.length, 1);
    process.kill(pids[0] as number, "SIGKILL");
    await until(() => driversOf(run), (now) => now.length === 0);
    at.file("finish.go", {});
    await sleep(300);
    const before = await at.ok("status", run);
    assert.equal(before.status, "interrupted");
    const calls = at.calls().map((one) => one.key);
    const receipt = await at.weef("kill", "--revision", "0", run, "b");
    assert.deepEqual([receipt.code, receipt.out.refused, receipt.out.revision, /revision 1/u.test(receipt.out.why)], [3, "stale_revision", 1, true]);
    assert.equal(queued(at.home, run), 0, "a stale kill was queued");
    await sleep(600);
    const after = await at.ok("status", run);
    assert.deepEqual([after.status, driversOf(run), at.calls().map((one) => one.key)], ["interrupted", [], calls]);
  } finally {
    at.file("finish.go", {});
    await at.weef("wait", run, "--timeout", "4");
  }
});

test("a dry run with the current revision shows the change, and with an old one is refused as stale", async () => {
  const at = box();
  const gate = { id: "hold", type: "gate", question: "Go?", options: ["yes", "no"] };
  const run = await at.start([gate]);
  await at.ok("wait", run);
  await at.ok("amend", run, "--revision", "0", "--patch", JSON.stringify({ name: "first" }));
  await at.ok("wait", run);
  const patch = JSON.stringify({ name: "second" });
  const diff = await at.weef("diff", run, "--patch", patch);
  assert.equal(diff.code, 0);
  assert.equal(diff.out.refused, undefined);
  const dry = await at.weef("amend", run, "--dry-run", "--revision", "1", "--patch", patch);
  assert.equal(dry.code, 0);
  assert.deepEqual(dry.out, diff.out);
  const stale = await at.weef("amend", run, "--dry-run", "--revision", "0", "--patch", patch);
  assert.deepEqual([stale.code, stale.out.refused, stale.out.revision], [3, "stale_revision", 1]);
  assert.equal((await at.ok("status", run)).revision, 1);
});

test("the command line and a request refuse a revision that is not a whole number from zero", async () => {
  const at = box();
  const run = await at.start([agent("a")]);
  await at.ok("wait", run);
  for (const bad of ["-1", "0.5", "x", "9007199254740993"]) {
    const cli = await at.weef("kill", "--revision", bad, run, "a");
    assert.deepEqual([cli.code, cli.out.refused?.errorType, /--revision/u.test(cli.out.refused?.error ?? "")], [2, "refused", true], bad);
  }
  const asked = spawnSync(process.execPath, [CLI, "ask"], {
    env: at.env, encoding: "utf8", input: JSON.stringify({ action: "kill", run, step: "a", revision: -1 }),
  });
  assert.equal(asked.status, 2);
  const large = spawnSync(process.execPath, [CLI, "ask"], {
    env: at.env, encoding: "utf8", input: `{"action":"kill","run":"${run}","step":"a","revision":9007199254740993}`,
  });
  assert.equal(large.status, 2);
  const stop = await at.weef("stop", "--revision", "0", run);
  assert.equal(stop.code, 2);
  const askedStop = spawnSync(process.execPath, [CLI, "ask"], {
    env: at.env, encoding: "utf8", input: JSON.stringify({ action: "stop", run, revision: 0 }),
  });
  assert.equal(askedStop.status, 2);
});

test("a run stored as version 8 is read, shown, answered and finished", async () => {
  const at = box();
  const nodes = [{ id: "hold", type: "gate", question: "Go?", options: ["yes", "no"] }, agent("later", { after: ["hold"] })];
  const run = await at.start(nodes);
  await at.ok("wait", run);
  const moved = await at.ok("amend", "--revision", "0", run, "--patch", JSON.stringify({ name: "renamed" }));
  assert.equal(moved.revision, 1);
  await at.ok("wait", run);
  // The shape version 8 wrote: the same run, and no revision in its receipts.
  const db = new DatabaseSync(join(at.home, "runs", run, "run.sqlite"), { timeout: 10_000 });
  try {
    const document = JSON.parse(String(db.prepare("SELECT document FROM run").get()?.["document"])) as { v: number; receipts?: Record<string, Record<string, unknown>> };
    document.v = 8;
    for (const receipt of Object.values(document.receipts ?? {})) delete receipt["revision"];
    db.prepare("UPDATE run SET document = ?").run(JSON.stringify(document));
  } finally {
    db.close();
  }
  const status = await at.ok("status", run);
  assert.deepEqual([status.name, status.status, status.revision], ["renamed", "held", 1]);
  const waited = await at.ok("wait", run);
  assert.deepEqual([waited.status, waited.revision], ["held", 1]);
  const released = await at.ok("release", "--revision", "1", run, "hold", "yes");
  assert.equal(released.revision, 1);
  assert.equal((await at.ok("wait", run)).status, "done");
});

test("pending news comes with the first stale refusal, and with no later one", async (t) => {
  const at = box();
  const mc = await client(t, at.env);
  t.after(() => mc.close());
  const gate = { id: "hold", type: "gate", question: "OK?", options: ["yes", "no"] };
  const started = await at.weefAs({ STANDIN_SESSION: "s1" }, "run", at.graph([gate, agent("later", { after: ["hold"] })]), "--on", "standin");
  const run = String(started.out.run);
  await at.ok("wait", run);
  await at.ok("amend", run, "--patch", JSON.stringify({ name: "changed" }));
  await at.ok("wait", run);
  await quiet(run);
  const sentCount = (): number => {
    const db = looking(join(at.home, "runs", run, "run.sqlite"));
    try {
      return Number(db.prepare("SELECT COUNT(*) AS n FROM sent").get()?.["n"]);
    } finally {
      db.close();
    }
  };
  const actions = [
    { action: "kill", step: "later" },
    { action: "steer", step: "later", text: "late" },
    { action: "amend", patch: { name: "old" } },
    { action: "release", gate: "hold", answer: "yes" },
    { action: "retry" },
  ];
  const carried: string[] = [];
  for (const one of actions) {
    const reply = await mc.weef({ ...one, run, revision: 0 });
    const said = reply.reply ?? reply;
    assert.deepEqual([said.refused, said.revision], ["stale_revision", 1], one.action);
    carried.push(reply.news ?? "");
  }
  // News comes with the first refusal; later refusals carry none, as it is told once.
  assert.match(carried[0] ?? "", /Gate hold asks/u);
  assert.deepEqual(carried.slice(1), ["", "", "", ""]);
  assert.equal(sentCount(), 1);
});

test("an amendment approved at the client stays with the run whose revision it checked", async (t) => {
  const at = box();
  const gate = { id: "go", type: "gate", question: "Go?", options: ["yes", "no"] };
  const first = await at.start([gate], "--lane-key", "blue");
  await at.ok("wait", first);
  await quiet(first);
  let other = "";
  const said = (...args: readonly string[]): any => {
    const done = spawnSync(process.execPath, [CLI, ...args], { env: at.env, encoding: "utf8", timeout: 12_000 });
    assert.equal(done.status, 0, done.stderr + done.stdout);
    return JSON.parse(done.stdout);
  };
  const { weef, close } = await client(t, at.env, () => {
    // While the person is asked, the checked run moves to revision 1, stops, and the lane holds a new run at 0.
    said("amend", first, "--patch", JSON.stringify({ name: "moved" }));
    said("wait", first);
    said("stop", first);
    other = String(said("run", at.file("other.json", { name: "other", nodes: [gate] }), "--lane-key", "blue").run);
    assert.notEqual(other, first);
    said("wait", other);
    return { action: "accept", content: { allow: true } };
  });
  t.after(() => close());
  const proposal = { name: "proposal", nodes: [gate, { id: "extra", type: "exec", argv: ["/usr/bin/true"], after: ["go"] }] };
  const reply = await weef({ action: "amend", lane_key: "blue", graph: proposal, revision: 0 });
  const answered = reply.reply ?? reply;
  assert.deepEqual([answered.refused, answered.revision], ["stale_revision", 1]);
  await quiet(other);
  const status = await at.ok("status", other);
  assert.deepEqual([status.name, status.revision], ["other", 0]);
  const db = looking(join(at.home, "runs", other, "run.sqlite"));
  try {
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM allowed").get()?.["n"]), 0, "the stale amendment wrote an approval on the new run");
  } finally {
    db.close();
  }
});

test("steer refusals name the revision the run has, as a kill does", async () => {
  const at = box();
  const run = await at.start([agent("a")]);
  await at.ok("wait", run);
  const amended = await at.ok("amend", "--revision", "0", run, "--patch", JSON.stringify({ nodes: { a: { goal: "new" } } }), "--accept", "*");
  assert.equal(amended.revision, 1);
  assert.equal((await at.ok("wait", run)).status, "done");
  const steer = await at.weef("steer", "--revision", "1", run, "a", "why?");
  const kill = await at.weef("kill", "--revision", "1", run, "a");
  assert.deepEqual([steer.code, steer.out.refused?.errorType, steer.out.refused?.revision], [3, "refused", 1]);
  assert.deepEqual([kill.code, kill.out.refused, kill.out.revision], [3, "over", 1]);
});
