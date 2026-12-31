import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { STORED_VERSION } from "@weefco/weef-core";
import { agent, box, looking, until } from "./support/box.ts";

const STANDIN = join(import.meta.dirname, "support", "standin-adapter.ts");

/** The store of a run as a newer weef would have left it: its document marked with another version. */
function markRun(at: ReturnType<typeof box>, run: string, v: number): void {
  const db = new DatabaseSync(join(at.home, "runs", run, "run.sqlite"), { timeout: 10_000 });
  try {
    db.prepare("update run set document = json_set(document, '$.v', ?)").run(v);
  } finally {
    db.close();
  }
}

test("a run document of a newer weef is refused by every command in one line, exit 2, and list goes on", async () => {
  const at = box({ "a#0": { says: { n: 1 } } });
  const newer = await at.start([agent("a")]);
  await at.ok("wait", newer);
  const mine = await at.start([agent("a")]);
  await at.ok("wait", mine);
  const version = STORED_VERSION + 1;
  markRun(at, newer, version);

  const graph = at.graph([agent("a")]);
  for (const args of [["status", newer], ["status", newer, "--detail"], ["wait", newer], ["stop", newer], ["kill", newer, "a"], ["retry", newer], ["steer", newer, "a", "go on"], ["release", newer, "g", "yes"], ["amend", newer, "--graph", graph], ["diff", newer, "--graph", graph]]) {
    const said = await at.weef(...args);
    assert.equal(said.code, 2, `${args.join(" ")}: ${said.stderr}`);
    assert.equal(said.stderr, "", `${args.join(" ")}: a refusal is one JSON value on stdout`);
    assert.equal(said.out.refused.errorType, "store_newer", args.join(" "));
    const error = String(said.out.refused.error);
    assert.ok(error.includes(newer), `${args.join(" ")} names the run: ${error}`);
    assert.match(error, /newer weef/u, `${args.join(" ")} says a newer weef made it: ${error}`);
    assert.ok(error.includes(String(version)), `${args.join(" ")} names the version the run has: ${error}`);
    assert.ok(error.includes(String(STORED_VERSION)), `${args.join(" ")} names the version this weef reads: ${error}`);
  }

  const listed = await at.weef("list");
  assert.equal(listed.code, 0, listed.stderr);
  const lines = listed.out.runs as readonly { readonly run: string; readonly status?: string; readonly unreadable?: string }[];
  assert.equal(lines.length, 2, JSON.stringify(lines));
  const good = lines.find(({ run }) => run === mine);
  assert.deepEqual([good?.status], ["done"]);
  const bad = lines.find(({ run }) => run === newer);
  assert.equal(bad?.status, undefined, "a run of a newer weef is never running");
  assert.match(bad?.unreadable ?? "", new RegExp(`run ${newer}.*newer weef.*${String(version)}.*${String(STORED_VERSION)}`, "u"));

  const ticked = await at.weef("tick");
  assert.equal(ticked.code, 0, ticked.stderr);
  assert.equal((await at.weef("inbox", "--owner", "standin:x")).code, 0);
});

/** A SQLite file of the pool or the lanes as a weef of another format left it: its tables with this version number. */
function dbAt(file: string, version: number, tables: string): void {
  const db = new DatabaseSync(file);
  try {
    db.exec(`${tables} PRAGMA user_version = ${String(version)};`);
  } finally {
    db.close();
  }
}

const SEATS_TABLES = "CREATE TABLE IF NOT EXISTS seat (nth INTEGER PRIMARY KEY, seat TEXT NOT NULL UNIQUE, run TEXT NOT NULL, since INTEGER NOT NULL, taken INTEGER NOT NULL, round TEXT, lender TEXT);"
  + "CREATE TABLE IF NOT EXISTS pool (id INTEGER PRIMARY KEY CHECK (id = 1), opens INTEGER NOT NULL, looked INTEGER NOT NULL);"
  + "INSERT INTO pool VALUES (1, 0, 0) ON CONFLICT DO NOTHING;";
const LANES_TABLES = "CREATE TABLE IF NOT EXISTS lane (key TEXT PRIMARY KEY, run TEXT NOT NULL);";

function versionOf(file: string): number {
  const db = looking(file);
  try {
    return Number(db.prepare("PRAGMA user_version").get()?.["user_version"]);
  } finally {
    db.close();
  }
}

test("a config.json of a newer weef is refused with the file, both numbers and that a newer weef made it", async () => {
  const at = box();
  at.file("config.json", { format: 2, harnesses: { standin: { module: STANDIN } }, seats: 0 });
  const graph = at.graph([agent("a")]);
  for (const args of [["harnesses"], ["validate", graph], ["run", graph], ["dispatch", graph, "--items", '["x"]']]) {
    const said = await at.weef(...args);
    assert.equal(said.code, 2, `${args.join(" ")}: ${said.stderr}`);
    assert.equal(said.out.refused.errorType, "store_newer", args.join(" "));
    const error = String(said.out.refused.error);
    assert.ok(error.includes("config.json"), `${args.join(" ")} names the file: ${error}`);
    assert.match(error, /format 2.*reads 1/u, `${args.join(" ")} names both numbers: ${error}`);
    assert.match(error, /a newer weef/u, `${args.join(" ")} says a newer weef made it: ${error}`);
  }
  assert.deepEqual(at.runs(), [], "no run was written under a config of a newer weef");
});

test("a config.json without a format is 1, and weef writes the number when it writes the file", async () => {
  const at = box();
  const addon = join(at.home, "addon.mjs");
  writeFileSync(addon, [
    `export default { name: "addon", keepsMaxTurns: false, refuse: () => undefined, start: () => ({ argv: [] }), hear: () => ({ turns: [] }) };`,
  ].join("\n"));
  assert.equal(at.file("config.json", { harnesses: { standin: { module: STANDIN } }, seats: 0 }) !== "", true);
  const added = await at.weef("harnesses", "--add", addon);
  assert.equal(added.code, 0, added.stderr);
  const written = JSON.parse(readFileSync(join(at.home, "config.json"), "utf8")) as { readonly format?: number; readonly harnesses: Record<string, unknown> };
  assert.deepEqual([written.format, Object.keys(written.harnesses).sort()], [1, ["addon", "standin"]]);
});

test("a seats.sqlite of a newer weef is refused with the file, both numbers and that a newer weef made it", async () => {
  const at = box();
  const graph = at.graph([agent("a")]);
  dbAt(join(at.home, "seats.sqlite"), 2, SEATS_TABLES);
  const sent = await at.weef("dispatch", graph, "--items", '["rain"]');
  assert.equal(sent.code, 2, `${sent.stderr}${JSON.stringify(sent.out)}`);
  assert.equal(sent.out.refused.errorType, "store_newer");
  const error = String(sent.out.refused.error);
  assert.ok(error.includes("seats.sqlite"), `names the file: ${error}`);
  assert.match(error, /format 2.*reads 1/u, `names both numbers: ${error}`);
  assert.match(error, /a newer weef/u, `says a newer weef made it: ${error}`);

  const started = await at.weef("run", graph);
  assert.ok(started.code === 0 || started.code === 4, `${started.stderr}${JSON.stringify(started.out)}`);
  const fail = started.code === 4 ? started : await at.weef("wait", String(started.out.run));
  assert.equal(fail.code, 4);
  const said = `${fail.stderr}${JSON.stringify(fail.out)}`;
  assert.match(said, /seats\.sqlite.*format 2.*reads 1.*a newer weef/u, said);
});

test("a lanes.sqlite of a newer weef is refused with the file, both numbers and that a newer weef made it", async () => {
  const at = box();
  const graph = at.graph([agent("a")]);
  dbAt(join(at.home, "lanes.sqlite"), 2, LANES_TABLES);
  for (const args of [["run", graph, "--lane-key", "crew"], ["status", "--lane-key", "crew"], ["dispatch", graph, "--items", '["x"]']]) {
    const said = await at.weef(...args);
    assert.equal(said.code, 2, `${args.join(" ")}: ${said.stderr}${JSON.stringify(said.out)}`);
    assert.equal(said.out.refused.errorType, "store_newer", args.join(" "));
    const error = String(said.out.refused.error);
    assert.ok(error.includes("lanes.sqlite"), `${args.join(" ")} names the file: ${error}`);
    assert.match(error, /format 2.*reads 1/u, `${args.join(" ")} names both numbers: ${error}`);
    assert.match(error, /a newer weef/u, `${args.join(" ")} says a newer weef made it: ${error}`);
  }
});

test("a seats.sqlite and a lanes.sqlite from before have no format and become 1 on their next write", async () => {
  const at = box({ "a#0": { says: { n: 1 } } });
  const graph = at.graph([agent("a")]);
  dbAt(join(at.home, "seats.sqlite"), 0, SEATS_TABLES);
  dbAt(join(at.home, "lanes.sqlite"), 0, LANES_TABLES);
  const made = await at.weef("run", graph, "--lane-key", "crew");
  assert.equal(made.code, 0, `${made.stderr}${JSON.stringify(made.out)}`);
  assert.equal((await at.ok("wait", String(made.out.run))).status, "done");
  assert.deepEqual([versionOf(join(at.home, "seats.sqlite")), versionOf(join(at.home, "lanes.sqlite"))], [1, 1]);
});

test("many starts at once on a home with no pool or lanes file yet all go on and the files end at format 1", async () => {
  // The agent is at work until every start has its answer: a run that is over leaves its lane, and a late start rightly makes another.
  const at = box({ "a#0": { says: { n: 1 }, waitsFor: "go" } });
  const graph = at.graph([agent("a")]);
  mkdirSync(at.home, { recursive: true });
  const said = await Promise.all(Array.from({ length: 6 }, () => at.weef("run", graph, "--lane-key", "race")));
  writeFileSync(join(at.home, "go.go"), "");
  const codes = said.map(({ code, stderr }) => [code, stderr]);
  assert.ok(said.every(({ code }) => code === 0), JSON.stringify(codes));
  const run = String(said[0]?.out.run);
  assert.ok(said.every(({ out }) => String(out.run) === run), "six starts of one lane started more than one run");
  assert.equal((await at.ok("wait", run)).status, "done");
  assert.deepEqual([versionOf(join(at.home, "seats.sqlite")), versionOf(join(at.home, "lanes.sqlite"))], [1, 1]);
});

test("a driver at work goes on with the last config it could read when the config turns newer", async () => {
  const at = box({ "a#0": { says: { ok: true }, waitsFor: "go" }, "b#0": { says: { ok: true } } });
  const run = await at.start([agent("a"), agent("b", { after: ["a"] })]);
  await until(at.calls, (all) => all.length === 1);
  at.file("config.json", { format: 2, harnesses: { standin: { module: STANDIN } }, seats: 0 });
  writeFileSync(join(at.home, "go.go"), "");
  const verdictOf = (): string | undefined => {
    const db = looking(join(at.home, "runs", run, "run.sqlite"), { timeout: 2000 });
    try {
      const document = JSON.parse(String(db.prepare("SELECT document FROM run").get()?.["document"])) as { readonly ended?: { readonly verdict: string } };
      return document.ended?.verdict;
    } catch {
      return undefined;
    } finally {
      db.close();
    }
  };
  await until(verdictOf, (verdict) => verdict === "done");
  assert.deepEqual(at.calls().map(({ key }) => key), ["a#0", "b#0"], "the driver went on with the last config it could read");
});

test("a config.json of a newer weef is refused by its format even when a field it knows has another shape", async () => {
  const at = box();
  at.file("config.json", { format: 2, harnesses: {}, seats: "many" });
  const said = await at.weef("harnesses");
  assert.equal(said.code, 2, `${said.stderr}${JSON.stringify(said.out)}`);
  assert.equal(said.stderr, "", "a refusal is one JSON value on stdout");
  assert.equal(said.out.refused.errorType, "store_newer");
  const error = String(said.out.refused.error);
  assert.ok(error.includes("config.json"), `names the file: ${error}`);
  assert.match(error, /format 2.*reads 1/u, `names both numbers: ${error}`);
  assert.match(error, /a newer weef/u, `says a newer weef made it: ${error}`);
});

test("a seats.sqlite of a newer weef with another table shape is refused by the format before any table is touched", async () => {
  const at = box();
  const graph = at.graph([agent("a")]);
  dbAt(join(at.home, "seats.sqlite"), 2, "CREATE TABLE IF NOT EXISTS pool (id INTEGER PRIMARY KEY CHECK (id = 1), opens INTEGER NOT NULL, looked INTEGER NOT NULL, extra TEXT);");
  const sent = await at.weef("dispatch", graph, "--items", '["rain"]');
  assert.equal(sent.code, 2, `${sent.stderr}${JSON.stringify(sent.out)}`);
  assert.equal(sent.stderr, "", "a refusal is one JSON value on stdout");
  assert.equal(sent.out.refused.errorType, "store_newer");
  const error = String(sent.out.refused.error);
  assert.ok(error.includes("seats.sqlite"), `names the file: ${error}`);
  assert.match(error, /format 2.*reads 1/u, `names both numbers: ${error}`);
  assert.match(error, /a newer weef/u, `says a newer weef made it: ${error}`);
});

test("a seats pool at format 1 is read while another process holds a write lock, and a dispatch sees its taken seats", async () => {
  const at = box({ "a#0": { says: { ok: true }, waitsFor: "go" } }, { seats: 1 });
  const graph = at.graph([agent("a")]);
  const waiting = await at.start([agent("a")]);
  await until(at.calls, (all) => all.length === 1);
  const seatFile = join(at.home, "seats.sqlite");
  const taken = (): number => {
    const db = looking(seatFile, { timeout: 5000 });
    try {
      return Number(db.prepare("SELECT COUNT(*) AS n FROM seat WHERE taken = 1").get()?.["n"] ?? 0);
    } finally {
      db.close();
    }
  };
  await until(taken, (n) => n >= 1);
  const holder = new DatabaseSync(seatFile, { timeout: 5000 });
  try {
    holder.exec("BEGIN IMMEDIATE; UPDATE pool SET opens = opens;");
    const wished = await at.weef("dispatch", graph, "--items", '["rain"]');
    assert.equal(wished.code, 0, `${wished.stderr}${JSON.stringify(wished.out)}`);
    const rows = wished.out.rows as readonly { readonly state: string; readonly reason?: string }[];
    assert.deepEqual(rows.map(({ state, reason }) => [state, reason]), [["held", "seat-wait"]]);
  } finally {
    try { holder.exec("ROLLBACK"); } catch { /* the transaction is already undone */ }
    holder.close();
  }
  writeFileSync(join(at.home, "go.go"), "");
  await at.ok("wait", waiting);
  assert.deepEqual(at.runs().length, 1, "the held item started no run");
});

test("a graph that asks for a later hermes-workflows release runs when it uses only what weef serves", async () => {
  const at = box();
  const later = at.file("asks-later.json", { name: "later", requires_plugin: "2.9.0", nodes: [agent("a")] });
  const ran = await at.ok("run", later);
  assert.equal((await at.ok("wait", String(ran.run))).status, "done");
  const settle = at.file("asks-settle.json", {
    name: "settle",
    requires_plugin: "2.9.0",
    nodes: [agent("f", { goal: "do {item}", fanout: { items: ["a", "b"], goal: "do {item}", quorum_mode: "settle" } })],
  });
  const said = await at.weef("run", settle);
  const words = `${said.stderr}${JSON.stringify(said.out)}`;
  assert.equal(said.code, 2, words);
  assert.match(words, /fanout\.quorum_mode/u, `names the key weef does not serve: ${words}`);
  assert.doesNotMatch(words, /hermes-workflows release/u, `no release floor stands in for the key: ${words}`);
});
