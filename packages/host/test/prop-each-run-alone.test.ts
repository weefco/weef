// One value of one stored run becomes anything at all. Every other run of the home is then listed and told word for word as before, the
// changed run has one row, and nothing throws. In a list too short for it the changed run has its row or is counted as an older one.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import * as Effect from "effect/Effect";
import { hostEnv, localFiles, next, open, want, type Round, type Turn } from "@weefco/weef-core";
import { rng, type Rng } from "../../core/test/support/gen.ts";
import { inbox } from "../src/news.ts";
import { createStore } from "../src/store.ts";
import { perform } from "../src/verbs.ts";

const SEED = Number(process.env["GAUNTLET_SEED"] ?? "20261231") >>> 0;
const CASES = Number(process.env["GAUNTLET_CASES"] ?? "300");
const OWNER = "standin:x";
const AT_MS = 1_700_000_000_000;

/** A step of each kind, and by the time it is stored: a fan-out that is through, a combining step at work, a failed step, an open question. */
const GRAPH = { name: "all", nodes: [
  { id: "a", type: "agent", goal: "a" },
  { id: "bad", type: "agent", goal: "bad", retry: { transient: 0, bounded: 0 } },
  { id: "fan", type: "agent", after: ["a"], fanout: { goal: "get {item}", items: ["p", "q"], quorum_mode: "all" } },
  { id: "tally", type: "agent", goal: "sum", after: ["fan"], consolidate: { from: "fan", batch: 1 } },
  { id: "ask", type: "gate", question: "go on?", options: ["yes", "no"], default_option: "yes", hold_timeout: 3600 },
] };

/** Stores such a run as its driver would have left it. */
function keep(home: string, id: string): void {
  const dir = join(home, "runs", id);
  const runDir = join(dir, "run");
  const files = localFiles(runDir);
  const opened = open(GRAPH, { env: hostEnv(), runDir, model: { provider: "p", modelId: "m" } }, { nowMs: AT_MS, draw: () => 0, files });
  if (!("run" in opened)) throw new Error(JSON.stringify(opened));
  let run = opened.run;
  const rounds: Record<string, Round> = {};
  const says = (role: Turn["role"], text: string): Turn => ({ role, parts: [{ kind: "text", text }], answered: true, inputTokens: 1 });
  for (let wake = 0; wake < 12; wake += 1) {
    for (const { id: prompt, key, text } of want(run).prompts) {
      rounds[prompt] ??= key.startsWith("tally") ? { state: "running", sentAtMs: AT_MS, turns: [says("user", text)] }
        : { state: "ended", sentAtMs: AT_MS, endedAtMs: AT_MS, turns: [says("user", text), says("assistant", "```json\n{\"n\": 1}\n```")], ...(key.startsWith("bad") ? { death: { kind: "exit", code: 1, capture: "it broke" } } : {}) };
    }
    run = next(run, { rounds }, { nowMs: AT_MS + wake, draw: () => 0, files });
  }
  createStore(dir, { harness: "standin", depth: 1, createdAtMs: AT_MS, owner: OWNER }, run, []);
}

type Path = readonly (string | number)[];
const pathsIn = (value: unknown, at: Path = []): readonly Path[] =>
  [at, ...(typeof value !== "object" || value === null ? [] : Object.keys(value).flatMap((key) => pathsIn((value as Record<string, unknown>)[key], [...at, Array.isArray(value) ? Number(key) : key])))];

/** The value with what is at the path in it gone, or another. */
function changed(value: unknown, path: Path, to: unknown): unknown {
  if (path.length === 0) return to;
  const made = structuredClone(value);
  let holder = made as Record<string | number, unknown>;
  for (const key of path.slice(0, -1)) holder = holder[key] as typeof holder;
  const last = path.at(-1) as string | number;
  if (to !== undefined) holder[last] = to;
  else if (Array.isArray(holder)) holder.splice(Number(last), 1);
  else delete holder[last];
  return made;
}

const ODD: readonly unknown[] = [undefined, null, 0, -1.5, "odd", true, [], {}, [null], { odd: null }];

function homeOf(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "weef-alone-"));
  const before = process.env["WEEF_HOME"];
  process.env["WEEF_HOME"] = home;
  t.after(() => {
    if (before === undefined) delete process.env["WEEF_HOME"]; else process.env["WEEF_HOME"] = before;
    rmSync(home, { recursive: true, force: true });
  });
  mkdirSync(join(home, "runs"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ harnesses: { standin: { module: join(import.meta.dirname, "support/standin-adapter.ts") } } }));
  for (const id of ["1-first", "2-odd", "3-last"]) keep(home, id);
  const dbs = ["1-first", "2-odd", "3-last"].map((id) => new DatabaseSync(join(home, "runs", id, "run.sqlite"), { timeout: 10_000 }));
  t.after(() => { for (const db of dbs) db.close(); });
  const odd = dbs[1] as DatabaseSync;
  const body = { run: "document", about: "body" } as const;
  return {
    stored: (table: keyof typeof body): unknown => JSON.parse(String(odd.prepare(`SELECT ${body[table]} AS it FROM ${table}`).get()?.["it"])),
    store: (table: keyof typeof body, value: unknown): void => { odd.prepare(`UPDATE ${table} SET ${body[table]} = ?`).run(JSON.stringify(value) ?? ""); },
    /** What the list says, and what the owner is told, of each run. */
    async look() {
      for (const db of dbs) db.exec("DELETE FROM sent");
      const rows = ((await Effect.runPromise(perform({ action: "list" }, {} as never))).said as { readonly runs: readonly { readonly run: string }[] }).runs;
      const short = (await Effect.runPromise(perform({ action: "list", limit: 1 }, {} as never))).said as { readonly runs: readonly { readonly run: string }[]; readonly more: number };
      const told: { readonly text: string; readonly runs: readonly string[] }[] = [];
      await Effect.runPromise(inbox(OWNER, (verb, run, more) => `${verb} ${run} ${JSON.stringify(more)}`, ({ text, notices }) => Effect.sync(() => { told.push({ text, runs: notices.map(({ run }) => run) }); })));
      return { rows, short, text: told.map(({ text }) => text).join("\n"), runs: told.flatMap(({ runs }) => runs) };
    },
  };
}

test("whatever one stored run holds, every other run is listed and told as if it did not", { timeout: 60_000 + CASES * 100 }, async (t) => {
  const at = homeOf(t);
  const good = { run: at.stored("run"), about: at.stored("about") };
  const others = (rows: readonly { readonly run: string }[]) => rows.filter(({ run }) => run !== "2-odd");
  const first = await at.look();
  assert.deepEqual(others(first.rows).map(({ run }) => run), ["3-last", "1-first"]);
  const textOf = (id: string): string => first.text.slice(first.text.indexOf(id === "1-first" ? "1-first" : "3-last"));
  assert.ok(["1-first", "2-odd", "3-last"].every((id) => first.runs.includes(id)) && textOf("1-first") !== "", first.text);
  const paths = { run: pathsIn(good.run), about: pathsIn(good.about) };
  const seen = { unreadable: 0, reads: 0 };
  for (let nth = 0; nth < CASES; nth += 1) {
    const seed = (SEED + nth * 7919) >>> 0;
    const r: Rng = rng(seed);
    const table = r.chance(0.1) ? "about" as const : "run" as const;
    const path = r.pick(paths[table]);
    const to = r.pick(ODD);
    at.store(table, changed(good[table], path, to));
    const what = `GAUNTLET_SEED=${String(seed)} GAUNTLET_CASES=1: ${table}.${path.join(".")} is ${to === undefined ? "gone" : JSON.stringify(to)}`;
    const now = await at.look().catch((cause: unknown) => assert.fail(`${what}: ${cause instanceof Error ? cause.stack ?? cause.message : String(cause)}`));
    assert.deepEqual(others(now.rows), others(first.rows), what);
    const own = now.rows.filter(({ run }) => run === "2-odd");
    assert.equal(own.length, 1, what);
    assert.deepEqual(others(now.short.runs), others(first.rows), `${what}: the short list`);
    assert.equal(now.short.runs.length + now.short.more, 3, `${what}: a run is in no row of the short list and not counted`);
    seen["unreadable" in (own[0] as object) ? "unreadable" : "reads"] += 1;
    for (const id of ["1-first", "3-last"]) assert.deepEqual(now.runs.filter((run) => run === id), first.runs.filter((run) => run === id), `${what}: what is told of ${id}`);
    at.store(table, good[table]);
  }
  if (CASES >= 300) assert.ok(seen.unreadable > 20 && seen.reads > 20, JSON.stringify(seen));
});
