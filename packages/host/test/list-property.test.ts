import assert from "node:assert/strict";
import { cpSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { rng } from "../../core/test/support/gen.ts";
import { box, driversOf, until } from "./support/box.ts";

type Row = { readonly run: string; readonly status?: string; readonly unreadable?: string; readonly gates?: readonly string[] };
type Reply = { readonly runs: readonly Row[]; readonly more: number };

/** A run of a home: one that is over, one that is not over because a gate still asks, or one whose document cannot be read. */
type Kind = "over" | "held" | "broken";
type Made = { readonly run: string; readonly kind: Kind };

const NOT_OVER: readonly string[] = ["running", "held", "interrupted"];

/** Names sort by when a run was made, the newest first. `at` is fixed width so the name order is the order of `at`. */
const nameOf = (at: number, kind: Kind): string => `20250101-${String(at).padStart(6, "0")}-${kind}-000000`;
/** A name older than every one `nameOf` makes. */
const olderName = (at: number): string => `19990101-${String(at).padStart(6, "0")}-over-000000`;

test("list over any home of runs and any limit shows the newest runs, all that are not over, and how many are left out", { timeout: 60_000 }, async () => {
  const at = box();
  const held = await at.start([{ id: "go", type: "gate", question: "Go?", options: ["yes", "no"] }]);
  assert.equal((await at.ok("wait", held)).status, "held");
  const done = await at.start([{ id: "says", type: "echo", output: "one" }]);
  assert.equal((await at.ok("wait", done)).status, "done");
  for (const run of [held, done]) await until(() => driversOf(run), (drivers) => drivers.length === 0);
  // One stored run of each kind, outside the runs folder: every case lays out its own home from these.
  const source = (kind: Kind, from: string): string => {
    const dir = join(at.home, "sources", kind);
    cpSync(join(at.home, "runs", from), dir, { recursive: true });
    if (kind === "broken") writeFileSync(join(dir, "run.sqlite"), "no database");
    return dir;
  };
  const sources: Record<Kind, string> = { over: source("over", done), held: source("held", held), broken: source("broken", done) };

  const newestFirst = (made: readonly Made[]): readonly Made[] => [...made].sort((a, b) => (a.run < b.run ? 1 : a.run > b.run ? -1 : 0));

  /** The whole contract of `list` for one home and one limit, where `undefined` is no limit at all. */
  const check = ({ runs, more }: Reply, made: readonly Made[], limit: number | undefined): void => {
    const newest = newestFirst(made);
    // The newest `limit` are on it whatever they are; of the older ones only those that are not over, and the ones that cannot be read.
    const expected = newest.filter((one, nth) => limit === undefined || nth < limit || one.kind !== "over");
    // A home of fewer runs than the default shows all of them.
    if (limit === undefined) assert.equal(newest.length <= 50, true, "this home is meant to fit in one reply without a limit");
    assert.deepEqual(runs.map(({ run }) => run), expected.map(({ run }) => run), `limit ${String(limit)}, ${String(more)} more`);
    assert.equal(more, newest.length - expected.length, "each run that is left out is counted");
    const kinds = new Map(made.map((one) => [one.run, one.kind]));
    for (const row of runs) {
      const kind = kinds.get(row.run);
      if (kind === "broken") {
        assert.equal(typeof row.unreadable, "string", `${String(row.run)} cannot be read`);
        assert.equal(row.status, undefined);
      } else if (kind === "held") {
        assert.equal(row.status, "held", `${String(row.run)} is not over`);
        assert.deepEqual(row.gates, ["go"]);
      } else {
        assert.equal(row.unreadable, undefined);
        assert.ok(typeof row.status === "string", `${String(row.run)} says where it stands`);
        assert.equal(NOT_OVER.includes(row.status), false, `${String(row.run)} is over: ${row.status}`);
      }
    }
  };

  const listed = async (limit: number | undefined): Promise<Reply> =>
    (limit === undefined ? await at.ok("list") : await at.ok("list", "--limit", String(limit))) as Reply;

  const seeds = Array.from({ length: 24 }, (_v, nth) => nth + 1);
  for (const seed of seeds) {
    const r = rng(seed);
    const count = 3 + r.int(14);
    const made: Made[] = Array.from({ length: count }, (_v, nth) => {
      const roll = r.next();
      const kind: Kind = roll < 0.55 ? "over" : roll < 0.8 ? "held" : "broken";
      return { run: nameOf(nth, kind), kind };
    });
    // The limit is sometimes none, sometimes zero, sometimes one, sometimes within the runs and sometimes past all of them.
    const limit = seed % 5 === 0 ? undefined
      : seed % 5 === 1 ? 0
      : seed % 5 === 2 ? 1
      : r.next() < 0.5 ? r.int(count + 1) : count + r.int(3);
    rmSync(join(at.home, "runs"), { recursive: true, force: true });
    for (const { run, kind } of made) cpSync(sources[kind], join(at.home, "runs", run), { recursive: true });
    const rows = await listed(limit);
    check(rows, made, limit);
    // More over runs older than every run of the home: with the same limit the runs on the list stay as they were and the count grows.
    if (limit !== undefined && limit < count && seed % 8 === 1) {
      const extra = 1 + r.int(3);
      const added: Made[] = Array.from({ length: extra }, (_v, nth) => ({ run: olderName(nth), kind: "over" as const }));
      for (const { run, kind } of added) cpSync(sources[kind], join(at.home, "runs", run), { recursive: true });
      const grown = await listed(limit);
      check(grown, [...made, ...added], limit);
      assert.deepEqual(grown.runs, rows.runs);
      assert.equal(grown.more, rows.more + extra);
    }
  }
});
