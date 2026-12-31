// A property over damaged stored documents: a run whose document core refuses to read is one unreadable row of `list`, one
// refusal line from every command to it, and none of it reaches the other runs of the home.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { STORED_VERSION } from "@weefco/weef-core";
import { rng, type Rng } from "../../core/test/support/gen.ts";
import { agent, box, driversOf, until } from "./support/box.ts";

/** A stored document is JSON and nothing more; damage is a value, not a type. */
type Json = Record<string, unknown>;

/** The object a value is, or an empty one: a damaged place to read a good document's field through. */
const asJson = (value: unknown): Json =>
  (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : {});

const SEED = 20261231;
const CASES = 12;
const LANES = 6;
const OWNER = "standin:x";

/** A run that has finished and one waiting for its agent are the two healthy shapes in the home. */
const seats = {
  "done#0": { says: { n: 1 } },
  "bad#0": { says: { n: 1 } },
  "lost#0": { says: { n: 1 }, waitsFor: "go" },
};

const runDb = (at: ReturnType<typeof box>, run: string): DatabaseSync =>
  new DatabaseSync(join(at.home, "runs", run, "run.sqlite"), { timeout: 10_000 });

/** The stored document of a run, byte for byte as the store holds it now. */
function documentTextOf(at: ReturnType<typeof box>, run: string): string {
  const db = runDb(at, run);
  try {
    return String(db.prepare("SELECT document FROM run").get()?.["document"]);
  } finally {
    db.close();
  }
}

/** Replaces the stored document of a run, as another writer would have left it. */
function writeDocument(at: ReturnType<typeof box>, run: string, text: string): void {
  const db = runDb(at, run);
  try {
    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE run SET document = ?").run(text);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

/** One way a good stored document is damaged: what it becomes, and the one line its run is refused with because of it. */
type Damage = {
  readonly name: string;
  readonly applied: (good: Json) => unknown;
  readonly why: (run: string) => string;
};

const unreadable = (run: string, why: string): string => `the run ${run} cannot be read: ${why}. The run is kept`;
const noRun = (run: string): string => unreadable(run, "the stored document is no run");

/** The node ids the stored graph names, which is where a real record sits. */
const nodeIds = (good: Json): readonly string[] => {
  const nodes = asJson(asJson(good["launch"])["graph"])["nodes"];
  return Array.isArray(nodes) ? nodes.map((node) => String(asJson(node)["id"])) : [];
};

function versionDamage(r: Rng): Damage {
  const newer = r.chance(0.5);
  const v = newer === true ? STORED_VERSION + 1 + r.int(4) : r.int(8);
  const writer = newer === true ? "a newer weef" : "an older weef";
  return {
    name: `a document of version ${String(v)}`,
    applied: (good) => ({ ...good, v }),
    why: (run) => `the run ${run} was written by ${writer}: its document is version ${String(v)}, and this weef reads ${String(STORED_VERSION)}`,
  };
}

function classWordDamage(r: Rng, good: Json): Damage {
  const key = r.pick(nodeIds(good));
  const field = r.chance(0.3) === true ? "caughtErrorClass" : "errorClass";
  const word = `from_the_future_${String(10 + r.int(90))}`;
  return {
    name: `a record of '${key}' whose ${field} is '${word}'`,
    applied: (doc) => {
      const copy = structuredClone(doc);
      const records = asJson(asJson(copy["wave"])["records"]);
      const record = records[key];
      records[key] = { ...asJson(record), [field]: word };
      return copy;
    },
    why: (run) => unreadable(run, `the checkpoint holds a record of '${key}' whose ${field} is not one of ours: '${word}'`),
  };
}

function nonObjectDamage(r: Rng): Damage {
  const value: unknown = r.pick([null, 7, "not a document", true, [STORED_VERSION]] as readonly unknown[]);
  return {
    name: `a stored document that is ${JSON.stringify(value)}`,
    applied: () => value,
    why: noRun,
  };
}

function recordShapeDamage(r: Rng, good: Json): Damage {
  const key = r.pick(nodeIds(good));
  const value: unknown = r.pick([7, 0, true, null, "not-a-record"] as readonly unknown[]);
  const shown = typeof value === "string" ? `'${value}'` : String(value);
  return {
    name: `a record of '${key}' that is ${JSON.stringify(value)}`,
    applied: (doc) => {
      const copy = structuredClone(doc);
      asJson(asJson(copy["wave"])["records"])[key] = value;
      return copy;
    },
    why: (run) => unreadable(run, `the checkpoint holds a record of '${key}' which is no record at all: ${shown}`),
  };
}

const TABLES = ["records", "live", "rows", "drain", "cells"] as const;

function checkpointDamage(r: Rng): Damage {
  const kind = r.int(4);
  if (kind === 0) {
    if (r.chance(0.5) === true) {
      return {
        name: "no checkpoint at all",
        applied: (doc) => {
          const copy = structuredClone(doc);
          delete copy["wave"];
          return copy;
        },
        why: noRun,
      };
    }
    const shape: unknown = r.pick([null, 7, "checkpoint", []] as readonly unknown[]);
    return {
      name: `a checkpoint that is ${JSON.stringify(shape)}`,
      applied: (doc) => ({ ...structuredClone(doc), wave: shape }),
      why: noRun,
    };
  }
  if (kind === 1) {
    const table = r.pick(TABLES);
    return {
      name: `a checkpoint with no ${table} table`,
      applied: (doc) => {
        const copy = structuredClone(doc);
        delete asJson(copy["wave"])[table];
        return copy;
      },
      why: noRun,
    };
  }
  if (kind === 2) {
    const table = r.pick(TABLES);
    const shape: unknown = table === "live" ? r.pick([null, 5, "live", {}] as readonly unknown[]) : r.pick([null, 5, "table", []] as readonly unknown[]);
    return {
      name: `a checkpoint whose ${table} table is ${JSON.stringify(shape)}`,
      applied: (doc) => {
        const copy = structuredClone(doc);
        asJson(copy["wave"])[table] = shape;
        return copy;
      },
      why: noRun,
    };
  }
  const ghost = `ghost_step_${String(r.int(100))}`;
  return {
    name: `a checkpoint whose live child is '${ghost}'`,
    applied: (doc) => {
      const copy = structuredClone(doc);
      asJson(copy["wave"])["live"] = [ghost];
      return copy;
    },
    why: (run) => unreadable(run, `the checkpoint holds '${ghost}', which the graph does not`),
  };
}

/** Every shape core refuses in a stored document, one family a turn across the cases. */
const FAMILIES: readonly ((r: Rng, good: Json) => Damage)[] = [
  (r) => versionDamage(r),
  classWordDamage,
  (r) => nonObjectDamage(r),
  (r) => checkpointDamage(r),
  recordShapeDamage,
];

/** One home of healthy runs beside damaged ones; every command over it must keep that line. */
async function oneCase(seed: number, nth: number): Promise<void> {
  const r = rng(seed);
  const tag = `seed ${String(seed)}`;
  const at = box(seats);
  const badCount = 1 + r.int(2);
  const withDone = badCount === 1 && r.chance(0.5);
  const started: string[] = [];
  try {
    const healthy: { readonly run: string; readonly status: "done" | "interrupted" }[] = [];
    if (withDone) {
      const run = await at.start([agent("done")], "--owner", OWNER);
      started.push(run);
      assert.equal((await at.ok("wait", run)).status, "done", `${tag}: a healthy run ends done`);
      healthy.push({ run, status: "done" });
    }
    const lost = await at.start([agent("lost")], "--owner", OWNER);
    started.push(lost);
    await until(async () => (await at.weef("status", lost)).out.steps.lost.state as string, (state) => state === "running");
    for (const pid of driversOf(lost)) process.kill(pid, "SIGKILL");
    await until(() => driversOf(lost), (pids) => pids.length === 0);
    healthy.push({ run: lost, status: "interrupted" });

    const damaged: { readonly run: string; readonly name: string; readonly why: string; readonly text: string }[] = [];
    for (let b = 0; b < badCount; b += 1) {
      const run = await at.start([agent("bad")], "--owner", OWNER);
      started.push(run);
      assert.equal((await at.ok("wait", run)).status, "done", `${tag}: the run to be damaged ends done first`);
      const goodText = documentTextOf(at, run);
      const good = JSON.parse(goodText) as Json;
      const family = FAMILIES[(nth + b) % FAMILIES.length] ?? ((rr: Rng) => versionDamage(rr));
      const damage = family(r, good);
      writeDocument(at, run, JSON.stringify(damage.applied(good)));
      const text = documentTextOf(at, run);
      assert.notEqual(text, goodText, `${tag}: the damage named '${damage.name}' changed the stored document`);
      damaged.push({ run, name: damage.name, why: damage.why(run), text });
    }

    const listed = await at.weef("list");
    assert.equal(listed.code, 0, `${tag}: list exits 0: ${listed.stderr}${JSON.stringify(listed.out)}`);
    assert.equal(listed.stderr, "", `${tag}: list writes nothing to stderr`);
    const rows = listed.out.runs as readonly Json[];
    assert.equal(rows.length, healthy.length + damaged.length, `${tag}: list has a row for every run: ${JSON.stringify(rows)}`);
    assert.deepEqual(rows.map((row) => row["run"]).sort(),
      [...healthy.map((one) => one.run), ...damaged.map((one) => one.run)].sort(), `${tag}: list names each run once`);
    for (const one of healthy) {
      const row = rows.find((each) => each["run"] === one.run);
      assert.ok(row !== undefined, `${tag}: list shows the healthy run ${one.run}`);
      assert.equal(row["status"], one.status, `${tag}: the healthy run ${one.run} stands as ${one.status}: ${JSON.stringify(row)}`);
      assert.equal("unreadable" in row, false, `${tag}: a healthy run is never unreadable: ${JSON.stringify(row)}`);
    }
    for (const one of damaged) {
      assert.deepEqual(rows.find((each) => each["run"] === one.run), { run: one.run, unreadable: one.why },
        `${tag}: one row for the run damaged by ${one.name}, naming its reason`);
    }

    const ticked = await at.weef("tick");
    assert.equal(ticked.code, 0, `${tag}: tick exits 0: ${ticked.stderr}${JSON.stringify(ticked.out)}`);
    assert.equal(ticked.stderr, "", `${tag}: tick writes nothing to stderr`);
    assert.deepEqual(ticked.out, { going: 1, started: [lost] }, `${tag}: tick drives the one healthy run without a driver`);
    await until(() => driversOf(lost), (pids) => pids.length > 0);
    writeFileSync(join(at.home, "go.go"), "");
    assert.equal((await at.ok("wait", lost)).status, "done", `${tag}: the run tick took up ends done`);

    const inbox = await at.weef("inbox", "--owner", OWNER);
    assert.equal(inbox.code, 0, `${tag}: inbox exits 0: ${inbox.stderr}${JSON.stringify(inbox.out)}`);
    assert.equal(inbox.stderr, "", `${tag}: inbox writes nothing to stderr`);
    const notices = inbox.out.notices as readonly { readonly run?: unknown }[];
    assert.ok(Array.isArray(notices), `${tag}: inbox answers with notices: ${JSON.stringify(inbox.out)}`);
    assert.deepEqual([...new Set(notices.map((notice) => String(notice.run)))].sort(), healthy.map((one) => one.run).sort(),
      `${tag}: inbox tells every healthy run and skips the damaged ones: ${JSON.stringify(inbox.out)}`);
    for (const one of damaged) {
      assert.equal(String(inbox.out.text ?? "").includes(one.run), false, `${tag}: inbox never names the damaged run ${one.run}`);
    }

    const verb = r.pick(["status", "wait", "stop"] as const);
    for (const one of damaged) {
      const said = await at.weef(verb, one.run);
      assert.equal(said.code, 2, `${tag}: ${verb} on the run damaged by ${one.name} exits 2: ${said.stderr}${JSON.stringify(said.out)}`);
      assert.equal(said.stderr, "", `${tag}: a refusal is one JSON value on stdout, with no stack: ${said.stderr}`);
      const refused = (said.out as { readonly refused?: { readonly error?: unknown } }).refused;
      assert.equal(refused?.error, one.why, `${tag}: ${verb} names the reason of the run damaged by ${one.name}`);
      assert.equal(/[\r\n]/u.test(String(refused?.error)), false, `${tag}: the refusal is one line`);
      assert.deepEqual(Object.keys(said.out as Json), ["refused"], `${tag}: the answer is that refusal and nothing else`);
      assert.equal(/\n\s+at\s/u.test(JSON.stringify(said.out)), false, `${tag}: the answer carries no stack`);
    }

    for (const one of damaged) {
      assert.equal(documentTextOf(at, one.run), one.text, `${tag}: the stored document damaged by ${one.name} is unchanged`);
    }
  } finally {
    writeFileSync(join(at.home, "go.go"), "");
    for (const run of started) {
      for (const pid of driversOf(run)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* it ended first */
        }
      }
    }
  }
}

test("a home with damaged stored documents keeps its healthy runs and one refusal line per damaged one", { timeout: 120_000 }, async () => {
  const failures: string[] = [];
  const queue = Array.from({ length: CASES }, (_, nth) => ({ nth, seed: SEED + nth }));
  const lanes = Array.from({ length: LANES }, async () => {
    for (;;) {
      const next = queue.shift();
      if (next === undefined) return;
      try {
        await oneCase(next.seed, next.nth);
      } catch (error) {
        failures.push(`case ${String(next.nth)} (seed ${String(next.seed)}): ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  });
  await Promise.all(lanes);
  assert.deepEqual(failures, [], `${String(failures.length)} of ${String(CASES)} damaged-document cases failed`);
});
