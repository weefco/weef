import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { STORED_VERSION, readRun } from "@weefco/weef-core";
import { openStore } from "../src/store.ts";
import { agent, box, driversOf, until } from "./support/box.ts";

type Stored = {
  readonly wave: { readonly records: Record<string, { errorClass?: string }> };
};

/** Rewrites the stored document of a run through `change`. */
function rewrite(at: ReturnType<typeof box>, run: string, change: (document: Stored) => unknown): void {
  const db = new DatabaseSync(join(at.home, "runs", run, "run.sqlite"), { timeout: 10_000 });
  try {
    db.exec("BEGIN IMMEDIATE");
    const row = db.prepare("SELECT document FROM run").get();
    const document = JSON.parse(String(row?.["document"])) as Stored;
    db.prepare("UPDATE run SET document = ?").run(JSON.stringify(change(document)));
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

/** The stored document of a run, as it is on disk now. */
function storedOf(at: ReturnType<typeof box>, run: string): Record<string, unknown> {
  const db = new DatabaseSync(join(at.home, "runs", run, "run.sqlite"), { timeout: 10_000 });
  try {
    return JSON.parse(String(db.prepare("SELECT document FROM run").get()?.["document"])) as Record<string, unknown>;
  } finally {
    db.close();
  }
}

const KINDS: readonly { readonly name: string; readonly why: RegExp; readonly damage: (document: Stored) => unknown }[] = [
  {
    name: "a record whose error class is not one of ours",
    damage: (document) => {
      const record = document.wave.records["bad"] ?? {};
      record.errorClass = "from_the_future";
      document.wave.records["bad"] = record;
      return document;
    },
    why: /the checkpoint holds a record of 'bad' whose errorClass is not one of ours: 'from_the_future'/u,
  },
  {
    name: "a document that is no run",
    damage: () => ({ v: STORED_VERSION }),
    why: /the stored document is no run/u,
  },
  {
    name: "a document that is no document",
    damage: () => null,
    why: /the stored document is no run/u,
  },
];

for (const kind of KINDS) {
  test(`a stored document refused for ${kind.name} is one unreadable line in list, and the other commands go on`, async (t) => {
    const at = box({ "bad#0": { says: { n: 1 } }, "good#0": { says: { n: 1 } }, "lost#0": { says: { n: 1 }, waitsFor: "go" } });
    t.after(() => { writeFileSync(join(at.home, "go.go"), ""); });
    const bad = await at.start([agent("bad")], "--owner", "standin:x");
    await at.ok("wait", bad);
    const good = await at.start([agent("good")]);
    await at.ok("wait", good);
    const lost = await at.start([agent("lost")]);
    await until(async () => (await at.weef("status", lost)).out.steps.lost.state as string, (state) => state === "running");
    for (const pid of driversOf(lost)) process.kill(pid, "SIGKILL");
    await until(() => driversOf(lost), (pids) => pids.length === 0);
    rewrite(at, bad, kind.damage);

    const listed = await at.weef("list");
    assert.equal(listed.code, 0, listed.stderr);
    const lines = listed.out.runs as readonly { readonly run: string; readonly status?: string; readonly unreadable?: string }[];
    assert.equal(lines.length, 3, JSON.stringify(lines));
    assert.deepEqual(lines.find(({ run }) => run === good)?.status, "done");
    assert.deepEqual(lines.find(({ run }) => run === lost)?.status, "interrupted");
    const line = lines.find(({ run }) => run === bad);
    const refused = line?.unreadable ?? "";
    assert.equal(line?.status, undefined, "a refused document is never running");
    assert.match(refused, new RegExp(`^the run ${bad} cannot be read: `, "u"));
    assert.match(refused, kind.why);
    assert.match(refused, /\. The run is kept$/u);

    for (const args of [["status", bad], ["status", bad, "--detail"], ["wait", bad], ["stop", bad]] as const) {
      const said = await at.weef(...args);
      assert.equal(said.code, 2, `${args.join(" ")}: ${said.stderr}${JSON.stringify(said.out)}`);
      assert.equal(said.stderr, "", `${args.join(" ")}: a refusal is one JSON value on stdout`);
      assert.equal(said.out.refused.error, refused, args.join(" "));
    }

    const inbox = await at.weef("inbox", "--owner", "standin:x");
    assert.equal(inbox.code, 0, `${inbox.stderr}${JSON.stringify(inbox.out)}`);
    assert.deepEqual(inbox.out, { text: "", notices: [] });

    const ticked = await at.weef("tick");
    assert.equal(ticked.code, 0, `${ticked.stderr}${JSON.stringify(ticked.out)}`);
    assert.equal(ticked.out.going, 1);
    assert.deepEqual(ticked.out.started, [lost]);
    writeFileSync(join(at.home, "go.go"), "");
    assert.equal((await at.ok("wait", lost)).status, "done");
  });
}

test("a run that is a fault to whoever asks for it alone is one line in list, and tick and inbox go on", async (t) => {
  const at = box({ "odd#0": { says: { n: 1 } }, "told#0": { says: { n: 1 } }, "lost#0": { says: { n: 1 }, waitsFor: "go" } });
  t.after(() => { writeFileSync(join(at.home, "go.go"), ""); });
  const odd = await at.start([agent("odd")], "--owner", "standin:x");
  await at.ok("wait", odd);
  const told = await at.start([agent("told")], "--owner", "standin:x");
  await at.ok("wait", told);
  const lost = await at.start([agent("lost")]);
  await until(async () => (await at.weef("status", lost)).out.steps.lost.state as string, (state) => state === "running");
  for (const pid of driversOf(lost)) process.kill(pid, "SIGKILL");
  await until(() => driversOf(lost), (pids) => pids.length === 0);
  rewrite(at, odd, (document) => ({ ...document, ended: null }));

  const listed = (await at.ok("list")).runs as readonly { readonly run: string; readonly status?: string; readonly unreadable?: string }[];
  const by = new Map(listed.map((one) => [one.run, one]));
  assert.deepEqual([listed.length, by.get(lost)?.status, by.get(told)?.status, by.get(odd)?.status], [3, "interrupted", "done", undefined]);
  assert.match(by.get(odd)?.unreadable ?? "", new RegExp(`^the run ${odd} cannot be read: .+\\. The run is kept$`, "u"));
  assert.deepEqual((await at.ok("inbox", "--owner", "standin:x")).notices.map(({ run }: { readonly run: string }) => run), [told]);
  assert.deepEqual((await at.ok("tick")).started, [lost]);
});

test("a store load refuses the document it reads now, not only the one it opened with", async () => {
  const at = box({ "a#0": { says: { n: 1 } } });
  const run = await at.start([agent("a")]);
  await at.ok("wait", run);
  const loaded = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const store = yield* openStore(join(at.home, "runs", run));
    const before = store.load();
    assert.equal(Result.isFailure(before), false, "a healthy run loads");
    rewrite(at, run, (document) => {
      const record = document.wave.records["a"] ?? {};
      record.errorClass = "from_the_future";
      document.wave.records["a"] = record;
      return document;
    });
    return store.load();
  })));
  assert.ok(Result.isFailure(loaded), "the store accepted a document it refuses to read");
  assert.equal(loaded.failure.message,
    `the run ${run} cannot be read: the checkpoint holds a record of 'a' whose errorClass is not one of ours: 'from_the_future'. The run is kept`);
});

test("a command whose receipt is saved beside a refused document answers in one line, and no stack", async (t) => {
  const at = box({ "work#0": { says: { ok: true }, waitsFor: "finish" } });
  t.after(() => { writeFileSync(join(at.home, "finish.go"), ""); });
  const run = await at.start([agent("work")]);
  await until(async () => (await at.weef("status", run)).out.steps.work.state as string, (state) => state === "running");
  await until(() => driversOf(run), (pids) => pids.length === 1);
  const file = join(at.home, "runs", run, "run.sqlite");
  const db = new DatabaseSync(file, { timeout: 5000 });
  try {
    db.exec(`CREATE TRIGGER next_class AFTER UPDATE ON run WHEN json_type(new.document, '$.receipts') = 'object'
      BEGIN UPDATE run SET document = json_set(new.document, '$.wave.records.work.errorClass', 'future_killed'); END`);
  } finally {
    db.close();
  }
  const killed = await at.weef("kill", run, "work");
  const expected = `the run ${run} cannot be read: the checkpoint holds a record of 'work' whose errorClass is not one of ours: 'future_killed'. The run is kept`;
  assert.equal(killed.code, 2, `${killed.stderr}${JSON.stringify(killed.out)}`);
  assert.equal(killed.stderr, "");
  assert.equal(killed.out.refused.error, expected);
  const stored = storedOf(at, run) as { readonly receipts?: Record<string, unknown>; readonly wave: { readonly records: Record<string, { readonly errorClass?: string }> } };
  assert.equal(stored.wave.records["work"]?.errorClass, "future_killed");
  assert.ok(Object.keys(stored.receipts ?? {}).length > 0, "the kill was carried out and its receipt saved");
  const shown = await at.weef("status", run);
  assert.equal(shown.code, 2);
  assert.equal(shown.out.refused.error, expected);
});

test("readRun lets a fault of core through and does not call it an unreadable document", async () => {
  const at = box({ "a#0": { says: { n: 1 } } });
  const run = await at.start([agent("a")]);
  await at.ok("wait", run);
  const stored = storedOf(at, run) as { readonly wave: Record<string, unknown> };
  const wave = stored.wave;
  const records = wave["records"];
  const fault = new Error("a fault of core");
  let reads = 0;
  Object.defineProperty(wave, "records", {
    enumerable: true,
    configurable: true,
    get: () => {
      reads += 1;
      if (reads === 1) return records;
      throw fault;
    },
  });
  assert.throws(() => readRun(stored), (error: unknown) => error === fault);
});

test("a store load refuses a document another build wrote as an open does", async () => {
  const at = box({ "a#0": { says: { n: 1 } } });
  const run = await at.start([agent("a")]);
  await at.ok("wait", run);
  const loaded = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const store = yield* openStore(join(at.home, "runs", run));
    rewrite(at, run, (document) => ({ ...document, v: STORED_VERSION + 1 }));
    return store.load();
  })));
  assert.ok(Result.isFailure(loaded), "the store accepted a document of another build");
  assert.equal(loaded.failure.type, "store_newer");
  assert.equal(loaded.failure.message,
    `the run ${run} was written by a newer weef: its document is version ${String(STORED_VERSION + 1)}, and this weef reads ${String(STORED_VERSION)}`);
});

test("a run stored before weef kept the time of its start is read as before", async () => {
  const at = box({ "old#0": { says: { n: 1 } } });
  const old = await at.start([agent("old")]);
  await at.ok("wait", old);
  rewrite(at, old, (document) => ({ ...document, startedAtMs: undefined }));
  assert.equal(storedOf(at, old)["startedAtMs"], undefined);
  assert.equal((await at.ok("status", old)).status, "done");
  assert.deepEqual((await at.ok("list")).runs.map(({ run, status }: { readonly run: string; readonly status: string }) => [run, status]), [[old, "done"]]);
});
