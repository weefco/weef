import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { agent, box, driversOf, lives, until } from "./support/box.ts";

/** Waits until the one agent is at work, and kills it when the test ends. */
async function agentAtWork(at: ReturnType<typeof box>, t: TestContext): Promise<void> {
  const [call] = await until(at.calls, (all) => all.length === 1);
  t.after(() => { if (call !== undefined && lives(call.pid)) process.kill(call.pid, "SIGKILL"); });
}

/** The store of a run cut to its first `bytes`, with its log of the same folder gone. */
function cut(at: ReturnType<typeof box>, run: string, bytes: number): void {
  const dir = join(at.home, "runs", run);
  const file = join(dir, "run.sqlite");
  writeFileSync(`${file}.cut`, readFileSync(file).subarray(0, bytes));
  renameSync(`${file}.cut`, file);
  for (const dead of ["run.sqlite-wal", "run.sqlite-shm"]) {
    try { writeFileSync(join(dir, dead), ""); } catch { /* it is not there */ }
  }
}

test("one run with a store cut to 4096 bytes is one line in `list` that says so, and the others go on", async () => {
  const at = box({ "a#0": { says: { n: 1 } } });
  const broken = await at.start([agent("a")]);
  await at.ok("wait", broken);
  const healthy = await at.start([agent("a")]);
  await at.ok("wait", healthy);
  cut(at, broken, 4096);

  const listed = await at.weef("list");
  assert.equal(listed.code, 0, listed.stderr);
  const lines = listed.out.runs as readonly { readonly run: string; readonly status?: string; readonly unreadable?: string; readonly done?: number }[];
  assert.equal(lines.length, 2, JSON.stringify(lines));
  const good = lines.find(({ run }) => run === healthy);
  assert.deepEqual([good?.status, good?.done], ["done", 1]);
  const bad = lines.find(({ run }) => run === broken);
  assert.match(bad?.unreadable ?? "", /run\.sqlite.*database disk image is malformed/u);
  assert.equal(bad?.status, undefined, "a run that cannot be read is never running");

  assert.equal((await at.weef("status", healthy)).code, 0);
  const refused = await at.weef("status", broken);
  assert.equal(refused.code, 2);
  assert.match(refused.out.refused.error, /run\.sqlite.*database disk image is malformed/u);
  assert.equal((await at.weef("tick")).code, 0);
  assert.equal((await at.weef("inbox", "--owner", "standin:x")).code, 0);
});

test("a run in a folder that is only readable can be looked at and listed", async () => {
  const at = box({ "a#0": { says: { n: 1 } } });
  const run = await at.start([agent("a")]);
  await at.ok("wait", run);
  const dir = join(at.home, "runs", run);
  const made = readdirSync(dir, { recursive: true, withFileTypes: true }).map((one) => join(one.parentPath, one.name));
  for (const one of [...made, dir].reverse()) chmodSync(one, statSync(one).isDirectory() ? 0o555 : 0o444);
  try {
    const shown = await at.weef("status", run);
    assert.equal(shown.code, 0, shown.stderr);
    assert.equal(shown.out.status, "done");
    const listed = await at.weef("list");
    assert.equal(listed.code, 0, listed.stderr);
    assert.deepEqual((listed.out.runs as readonly { readonly run: string; readonly status: string }[]).map(({ run: id, status }) => [id, status]), [[run, "done"]]);
  } finally {
    for (const one of [dir, ...made]) chmodSync(one, statSync(one).isDirectory() ? 0o755 : 0o644);
  }
});

test("a run whose lock cannot be read is driven by nothing, and `wait` on it ends with a refusal", async (t) => {
  const at = box({ "a#0": { says: { n: 1 }, waitsFor: "go" } });
  const run = await at.start([agent("a")]);
  await agentAtWork(at, t);
  for (const pid of driversOf(run)) process.kill(pid, "SIGKILL");
  await until(() => driversOf(run), (pids) => pids.length === 0);
  writeFileSync(join(at.home, "runs", run, "driver.sqlite"), "garbage not a sqlite database\n");

  const shown = await at.ok("status", run, "--detail");
  assert.deepEqual([shown.state, shown.driven], ["interrupted", false], "a lock that cannot be read holds nothing");
  const waited = await at.weef("wait", run);
  assert.equal(waited.code, 4, `${waited.stderr}${JSON.stringify(waited.out)}`);
  const why = `${waited.stderr}${JSON.stringify(waited.out)}`;
  assert.match(why, /driver\.sqlite.*(is not a database|cannot be read)/u, why);
});

test("a store of another format is one line in `list`, and takes the lane no longer", async () => {
  const at = box({ "a#0": { says: { n: 1 } } });
  const old = await at.start([agent("a")], "--lane-key", "crew");
  await at.ok("wait", old);
  const file = join(at.home, "runs", old, "run.sqlite");
  const db = new DatabaseSync(file, { timeout: 10_000 });
  db.exec("PRAGMA user_version = 1");
  db.close();
  const listed = (await at.ok("list")).runs as readonly { readonly run: string; readonly unreadable?: string }[];
  assert.match(listed.find(({ run }) => run === old)?.unreadable ?? "", /format 1.*reads 2/u);
  const next = await at.weef("run", at.graph([agent("a")]), "--lane-key", "crew");
  assert.equal(next.code, 0, next.stderr);
  assert.notEqual(next.out.run, old);
  assert.match(String(next.out.warnings ?? ""), /crew/u);
  await at.ok("wait", next.out.run as string);
});

test("a store of 0 bytes says it is empty, not that there is no run", async () => {
  const at = box({ "a#0": { says: { n: 1 } } });
  const run = await at.start([agent("a")]);
  await at.ok("wait", run);
  writeFileSync(join(at.home, "runs", run, "run.sqlite"), "");
  const refused = await at.weef("status", run);
  assert.equal(refused.code, 2);
  assert.match(refused.out.refused.error, /run\.sqlite.*empty/u);
  assert.doesNotMatch(refused.out.refused.error, /there is no run/u);
});

test("a start whose store cannot be written refuses in the words of weef, leaves no `.new`, and frees the lane", async () => {
  const at = box({ "a#0": { says: { n: 1 } } });
  const runs = join(at.home, "runs");
  const file = at.graph([agent("a")]);
  mkdirSync(runs, { recursive: true });
  // A file-size limit holds for root too: at 32 blocks the lanes file fits and a run's store does not.
  const refused = await at.weefUnder(32, "run", file, "--lane-key", "stuck");
  assert.equal(refused.code, 2, `${refused.stderr}${JSON.stringify(refused.out)}`);
  assert.doesNotMatch(refused.stderr, /ERR_SQLITE_ERROR|ENOSPC|EFBIG|disk I\/O/u);
  assert.match(`${refused.stderr}${JSON.stringify(refused.out)}`, /was not written|store_not_written/u);
  assert.deepEqual(readdirSync(runs), [], "no folder of a run that was not stored is left");
  const gone = await at.weef("status", "--lane-key", "stuck");
  assert.equal(gone.code, 2, `${gone.stderr}${JSON.stringify(gone.out)}`);
  assert.equal(gone.out.refused.errorType, "lane_unused", "the lane names no run that was not stored");
  const next = await at.weef("run", file, "--lane-key", "stuck");
  assert.equal(next.code, 0, next.stderr);
  assert.equal((await at.ok("wait", next.out.run as string)).status, "done");
  assert.ok(!readdirSync(runs).some((name) => name.endsWith(".new")));
});

test("a start with a limit so small that the lanes file cannot be written refuses in its words, and no stack trace", async () => {
  const at = box({ "a#0": { says: { n: 1 } } });
  const file = at.graph([agent("a")]);
  // 16 blocks: the lanes file itself cannot be written.
  const refused = await at.weefUnder(16, "run", file, "--lane-key", "stuck");
  assert.equal(refused.code, 2, `${refused.stderr}${JSON.stringify(refused.out)}`);
  const said = `${refused.stderr}${JSON.stringify(refused.out)}`;
  assert.match(said, /lanes\.sqlite/u, said);
  assert.doesNotMatch(refused.stderr, /^\s+at |ERR_SQLITE_ERROR|Error: disk I\/O error/u, refused.stderr);
  const gone = await at.weef("status", "--lane-key", "stuck");
  assert.equal(gone.code, 2, `${gone.stderr}${JSON.stringify(gone.out)}`);
  assert.equal(gone.out.refused.errorType, "lane_unused");
  const next = await at.weef("run", file, "--lane-key", "stuck");
  assert.equal(next.code, 0, next.stderr);
  assert.equal((await at.ok("wait", next.out.run as string)).status, "done");
});

test("a damaged seats pool is refused with its file and its reason, and not as a driver that gave up", async () => {
  const at = box({ "a#0": { says: { n: 1 } } });
  writeFileSync(join(at.home, "seats.sqlite"), "not a sqlite database\n");
  const started = await at.weef("run", at.graph([agent("a")]));
  assert.ok(started.code === 0 || started.code === 4, `${started.stderr}${JSON.stringify(started.out)}`);
  const id = started.code === 0 ? String(started.out.run) : "";
  const fail = started.code === 4 ? started : await at.weef("wait", id);
  const said = `${fail.stderr}${JSON.stringify(fail.out)}`;
  assert.equal(fail.code, 4, said);
  assert.match(said, /seats\.sqlite.*file is not a database/u, said);
  assert.doesNotMatch(fail.stderr, /ERR_SQLITE_ERROR|database is not open/u);
});

test("a run whose saved document or about is not JSON is one line in `list`, and `status` of it is a refusal", async () => {
  const at = box({ "a#0": { says: { n: 1 } } });
  const bad = await at.start([agent("a")]);
  await at.ok("wait", bad);
  const healthy = await at.start([agent("a")]);
  await at.ok("wait", healthy);
  const file = join(at.home, "runs", bad, "run.sqlite");
  const db = new DatabaseSync(file, { timeout: 10_000 });
  db.exec("BEGIN IMMEDIATE");
  db.prepare("UPDATE run SET document = ?").run('{"v":8,"nodes":[{{{{}');
  db.exec("COMMIT");
  db.close();

  const listed = await at.weef("list");
  assert.equal(listed.code, 0, listed.stderr);
  const lines = listed.out.runs as readonly { readonly run: string; readonly status?: string; readonly unreadable?: string }[];
  assert.equal(lines.length, 2, JSON.stringify(lines));
  assert.equal(lines.find(({ run }) => run === healthy)?.status, "done");
  const line = lines.find(({ run }) => run === bad);
  assert.match(line?.unreadable ?? "", /run\.sqlite.*cannot be read/u);
  assert.equal(line?.status, undefined);
  const refused = await at.weef("status", bad);
  assert.equal(refused.code, 2, `${refused.stderr}${JSON.stringify(refused.out)}`);
  assert.match(refused.out.refused.error, /run\.sqlite.*cannot be read/u);
  assert.equal((await at.weef("tick")).code, 0);

  const lost = await at.start([agent("a")]);
  await at.ok("wait", lost);
  const other = new DatabaseSync(join(at.home, "runs", lost, "run.sqlite"), { timeout: 10_000 });
  other.exec("DROP TABLE about");
  other.close();
  const again = await at.weef("list");
  assert.equal(again.code, 0, again.stderr);
  const unreadable = (again.out.runs as readonly { readonly run: string; readonly unreadable?: string }[]).filter((one) => one.run !== healthy && one.run !== bad);
  assert.equal(unreadable.length, 1, JSON.stringify(again.out));
  assert.match(unreadable[0]?.unreadable ?? "", /run\.sqlite.*cannot be read/u);
  assert.equal((await at.weef("status", lost)).code, 2);
  assert.equal((await at.weef("tick")).code, 0);
});

test("a damaged lanes file is a refusal that names it, and no stack trace", async () => {
  const at = box({ "a#0": { says: { n: 1 } } });
  const file = at.graph([agent("a")]);
  writeFileSync(join(at.home, "lanes.sqlite"), "not a sqlite database\n");
  const shown = await at.weef("status", "--lane-key", "k1");
  assert.equal(shown.code, 2, `${shown.stderr}${JSON.stringify(shown.out)}`);
  const shownSaid = `${shown.stderr}${JSON.stringify(shown.out)}`;
  assert.match(shownSaid, /lanes\.sqlite.*not a database/u);
  assert.doesNotMatch(shownSaid, /at .*lanes\.ts|Error: file is not a database/u);
  const started = await at.weef("run", file, "--lane-key", "k1");
  assert.equal(started.code, 2, `${started.stderr}${JSON.stringify(started.out)}`);
  const startedSaid = `${started.stderr}${JSON.stringify(started.out)}`;
  assert.match(startedSaid, /lanes\.sqlite.*not a database/u);
  assert.doesNotMatch(startedSaid, /at .*lanes\.ts/u);
});

test("`dispatch` with a damaged seats pool answers with refusal rows that name the pool", async () => {
  const at = box({ "a#0": { says: { n: 1 } } });
  const file = at.graph([agent("a")]);
  writeFileSync(join(at.home, "seats.sqlite"), "not a sqlite database\n");
  const sent = await at.weef("dispatch", file, "--items", at.file("items.json", ["rain"]));
  assert.ok(sent.code === 3, `${sent.stderr}${JSON.stringify(sent.out)}`);
  assert.ok(sent.out !== undefined, sent.stderr);
  const [row] = sent.out.rows as readonly { readonly state: string; readonly reason?: string }[];
  assert.equal(row?.state, "refused");
  assert.match(row?.reason ?? "", /seats\.sqlite.*file is not a database/u);
  assert.doesNotMatch(sent.stderr, /ERR_SQLITE_ERROR|at poolReady/u);
});

/** Makes a driver wait at the seats pool before it finds that the file is damaged. */
const SLOW_POOL = `--preload data:text/javascript,${encodeURIComponent(`import { DatabaseSync } from "node:sqlite";
const { prepare } = DatabaseSync.prototype;
DatabaseSync.prototype.prepare = function (sql) {
  if (/user_version/u.test(sql) && this.location().endsWith("seats.sqlite")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
  return prepare.call(this, sql);
};`)}`;

test("a run whose drivers all die at work says why the last one did", async (t) => {
  const at = box({ "a#0": { says: { n: 1 }, waitsFor: "go" } });
  const run = await at.start([agent("a")]);
  await agentAtWork(at, t);
  for (const pid of driversOf(run)) process.kill(pid, "SIGKILL");
  await until(() => driversOf(run), (pids) => pids.length === 0);
  writeFileSync(join(at.home, "seats.sqlite"), "not a sqlite database\n");
  const { code, stderr, out } = await at.weefAs({ BUN_OPTIONS: SLOW_POOL }, "wait", run);
  assert.equal(code, 4, stderr);
  assert.match(out.refused.error, /5 drivers of run .* have died one after the other: .*seats\.sqlite.*not a database/u);
});

/** The same, and the fifth driver does not come up in the time that a driver is given for it. */
const LATE_FIFTH = `${SLOW_POOL} --preload data:text/javascript,${encodeURIComponent(`import { appendFileSync, readFileSync } from "node:fs";
if (process.argv.includes("drive")) {
  appendFileSync(process.env.WEEF_STARTS, "x");
  if (readFileSync(process.env.WEEF_STARTS, "utf8").length === 5) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000);
}`)}`;

test("a run whose drivers all die says why the others did when the last one is too slow to say anything", async (t) => {
  const at = box({ "a#0": { says: { n: 1 }, waitsFor: "go" } });
  const run = await at.start([agent("a")]);
  await agentAtWork(at, t);
  for (const pid of driversOf(run)) process.kill(pid, "SIGKILL");
  await until(() => driversOf(run), (pids) => pids.length === 0);
  writeFileSync(join(at.home, "seats.sqlite"), "not a sqlite database\n");
  const { code, stderr, out } = await at.weefAs({ BUN_OPTIONS: LATE_FIFTH, WEEF_STARTS: join(at.home, "starts") }, "wait", run);
  assert.equal(code, 4, stderr);
  assert.match(out.refused.error, /5 drivers of run .* have died one after the other: .*seats\.sqlite.*not a database/u);
});

test("a driver that gives up tells the reason of this driver, not one left in the log before", async (t) => {
  const at = box({ "a#0": { says: { n: 1 }, waitsFor: "go" } });
  const run = await at.start([agent("a")]);
  await agentAtWork(at, t);
  for (const pid of driversOf(run)) process.kill(pid, "SIGKILL");
  await until(() => driversOf(run), (pids) => pids.length === 0);
  const dir = join(at.home, "runs", run);
  writeFileSync(join(dir, "driver.sqlite"), "garbage not a sqlite database\n");
  const first = await at.weef("wait", run);
  assert.equal(first.code, 4, `${first.stderr}${JSON.stringify(first.out)}`);
  assert.match(first.out.refused.error, /driver\.sqlite.*not a database/u);
  const log = readFileSync(join(dir, "driver.log"), "utf8");
  assert.ok(log.includes("driver.sqlite"), log);

  rmSync(join(dir, "driver.sqlite"), { force: true });
  writeFileSync(join(at.home, "seats.sqlite"), "not a sqlite database\n");
  const second = await at.weef("wait", run);
  assert.equal(second.code, 4, `${second.stderr}${JSON.stringify(second.out)}`);
  assert.match(second.out.refused.error, /seats\.sqlite.*not a database/u, second.stderr);
  assert.doesNotMatch(second.out.refused.error, /driver\.sqlite.*not a database/u, second.stderr);
});

test("a driver that dies of a refusal writes its reason as the one line `weef:` and exits with its code", async (t) => {
  const at = box({ "a#0": { says: { n: 1 }, waitsFor: "go" } });
  const run = await at.start([agent("a")]);
  await agentAtWork(at, t);
  for (const pid of driversOf(run)) process.kill(pid, "SIGKILL");
  await until(() => driversOf(run), (pids) => pids.length === 0);
  writeFileSync(join(at.home, "seats.sqlite"), "not a sqlite database\n");
  const drove = await at.weef("drive", "--run", run);
  assert.equal(drove.code, 2, `${drove.stderr}${JSON.stringify(drove.out)}`);
  assert.match(drove.stderr, /^weef: the seats pool .*seats\.sqlite cannot be read: .*file is not a database/u, drove.stderr);
  assert.doesNotMatch(drove.stderr, /Refused:|^\s+at /mu, drove.stderr);
});
