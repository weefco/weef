// The property: the times that `list`, `status` and `status --detail` report for a run are the stored document's own, each
// reply agrees with the others, and each step says the times its record carries — over graphs of every shape and ending.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validate, view, type Run } from "@weefco/weef-core";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import { gauntletCase, rng } from "../../core/test/support/gen.ts";
import type { JsonObject, JsonValue } from "../../core/src/grammar/types.ts";
import { simulate, typedGraph, type MemoryStore, type Script, type TapeEntry } from "../../core/test/support/simulate.ts";
import { brief, detailed, lineOf, type Status } from "../src/runs.ts";
import { createStore, type About } from "../src/store.ts";

const SEED = Number(process.env["GAUNTLET_SEED"] ?? "20261231") >>> 0;
const CASES = Number(process.env["GAUNTLET_CASES"] ?? (process.env["GAUNTLET_DEEP"] === "1" ? 120 : 32));
const ENV = corpusEnv({ argvStableRoots: ["/srv/wf-stable"] });

type Raw = Record<string, unknown>;
type Built = { [key: string]: JsonValue };
type Times = { readonly startedAtMs?: number; readonly endedAtMs?: number; readonly changedAtMs?: number };
const isMs = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Every instant the stored document records of the run's work: its own start and end, each entry of its times table, and
 *  each child that has begun. An agent that has had no prompt has not begun, whatever its row holds. */
function recordedIn(document: Run): readonly number[] {
  const raw = document as unknown as Raw;
  const at: number[] = [];
  if (isMs(raw["startedAtMs"])) at.push(raw["startedAtMs"]);
  if (isMs(raw["endedAtMs"])) at.push(raw["endedAtMs"]);
  for (const one of Object.values((raw["times"] ?? {}) as Record<string, Raw>)) {
    if (isMs(one?.["startedAtMs"])) at.push(one["startedAtMs"]);
    if (isMs(one?.["endedAtMs"])) at.push(one["endedAtMs"]);
  }
  for (const one of Object.values((raw["children"] ?? {}) as Record<string, Raw>)) {
    if (one?.["kind"] === "agent" && one?.["asked"] === 0) continue;
    if (isMs(one?.["startedAtMs"])) at.push(one["startedAtMs"]);
  }
  return at;
}

/** What was planted in the folder of a run that counts as written, by its folder: the test's own list, in whole milliseconds. */
const written = new Map<string, readonly number[]>();

/** The times the document and, while the run is not over, its round folder hold. */
function expectedTimes(document: Run, dir: string): Times {
  const raw = document as unknown as Raw;
  const startedAtMs = isMs(raw["startedAtMs"]) ? raw["startedAtMs"] : undefined;
  const endedAtMs = isMs(raw["endedAtMs"]) ? raw["endedAtMs"] : undefined;
  const at = [...recordedIn(document)];
  if (raw["ended"] === undefined && startedAtMs !== undefined) at.push(...written.get(dir) ?? []);
  return {
    ...(startedAtMs === undefined ? {} : { startedAtMs }),
    ...(at.length === 0 ? {} : { changedAtMs: Math.max(...at) }),
    ...(endedAtMs === undefined ? {} : { endedAtMs }),
  };
}

const timesIn = (reply: Raw): readonly (number | undefined)[] => [reply["startedAtMs"] as number | undefined, reply["changedAtMs"] as number | undefined, reply["endedAtMs"] as number | undefined];

/** The three times of a reply, their order, and that a time the run does not have is left out and not written as nothing. */
function judgeTimes(where: string, reply: Raw, want: Times, over: boolean): void {
  assert.deepEqual(timesIn(reply), [want.startedAtMs, want.changedAtMs, want.endedAtMs], where);
  for (const key of ["startedAtMs", "changedAtMs", "endedAtMs"] as const) {
    assert.equal(Object.hasOwn(reply, key), want[key] !== undefined, `${where}: ${key} is ${Object.hasOwn(reply, key) ? "present" : "absent"}`);
  }
  if (!over) assert.ok(!Object.hasOwn(reply, "endedAtMs"), `${where}: a run that is not over has an end`);
  if (want.endedAtMs !== undefined) {
    assert.ok((want.startedAtMs as number) <= (want.changedAtMs as number) && (want.changedAtMs as number) <= want.endedAtMs,
      `${where}: ${JSON.stringify(timesIn(reply))} is out of order`);
  }
}

/** A generated run, every document it was stored as, the tape it ran to, and the graph's fan-out sizes. */
type Lived = { readonly documents: readonly Run[]; readonly items: number; readonly verdict: string | undefined };

function generated(seed: number): Lived | undefined {
  const made = gauntletCase(seed, 4 + (seed % 14));
  const r = rng((seed ^ 0x51de_ca5e) >>> 0);
  const graph = structuredClone(made.graph) as Built;
  let items = 0;
  for (const node of graph["nodes"] as Built[]) {
    delete node["rework"];
    if (node["type"] !== "echo" && node["type"] !== "join" && r.chance(0.15)) node["wake_tier"] = "silent";
    const fan = node["fanout"] as Built | undefined;
    if (Array.isArray(fan?.["items"])) items += (fan["items"] as JsonValue[]).length;
  }
  const tape = structuredClone(made.tape) as Script;
  const agents = Object.fromEntries(Object.entries(tape.agents ?? {}).map(([key, entry]): [string, TapeEntry] =>
    [key, r.chance(0.2) ? { exit: 1, reply: "died: signal", ...(entry.sleep_before === undefined ? {} : { sleep_before: entry.sleep_before }) } : entry]));
  // A graph whose questions nobody answers holds, so both over and held runs are in the lot.
  const gates = r.chance(0.25) ? {} : (tape.gates ?? {});
  if (!validate(graph as JsonObject, ENV).ok) return undefined;
  const script: Script = { ...tape, agents, gates, concurrency: 1 + r.int(3), item_concurrency: 2 };
  const documents: Run[] = [];
  const store: MemoryStore = { children: [], onCommit: (side) => { if (side === "after") documents.push(structuredClone(store.run as Run)); } };
  const { trace } = simulate({ name: String(graph["name"]), ...typedGraph(graph as JsonObject), script, trace: {} }, undefined, store);
  return { documents, items, verdict: typeof trace["verdict"] === "string" ? trace["verdict"] : undefined };
}

/** Plants what agents and commands print in the folder of a run at the given instants, and beside it what neither of them wrote. */
function plant(dir: string, files: readonly (readonly [string, number])[], strays: number): void {
  const put = (path: string, at: number): void => { writeFileSync(path, "printing\n"); utimesSync(path, at / 1000, at / 1000); };
  for (const [key, at] of files) {
    if (key.startsWith("command.")) put(join(dir, key), at);
    else { mkdirSync(join(dir, "rounds", key), { recursive: true }); put(join(dir, "rounds", key, "stdout"), at); }
  }
  written.set(dir, files.map(([, at]) => Math.floor(at)));
  // A file where a folder should be, a folder without any file, and a link to nothing, all newer than the rest.
  const late = Math.max(...files.map(([, at]) => at)) + 60_000;
  mkdirSync(join(dir, "rounds"), { recursive: true });
  if (strays % 4 === 1) put(join(dir, "rounds", ".DS_Store"), late);
  if (strays % 4 === 2) mkdirSync(join(dir, "rounds", "empty"));
  if (strays % 4 === 3) { mkdirSync(join(dir, "rounds", "gone")); symlinkSync(join(dir, "nowhere"), join(dir, "rounds", "gone", "stdout")); }
}

test("list, status and status --detail report the run's own times, the newest instant the document records, and each step's", () => {
  const home = mkdtempSync(join(tmpdir(), "weef-times-prop-"));
  const was = process.env["WEEF_HOME"];
  process.env["WEEF_HOME"] = home;
  mkdirSync(join(home, "runs"), { recursive: true });
  const met = { over: 0, held: 0, running: 0, items: 0, verdicts: new Set<string>(), stripped: 0, planted: 0 };
  let ran = 0;
  try {
    for (let seed = SEED; seed < SEED + CASES; seed += 1) {
      const life = generated(seed);
      if (life === undefined) continue;
      ran += 1;
      if (life.items > 0) met.items += 1;
      if (life.verdict !== undefined) met.verdicts.add(life.verdict);
      const picks = [0, Math.floor(life.documents.length / 2), life.documents.length - 1];
      for (const at of new Set(picks)) {
        const stored = life.documents[at] as Run;
        // Now and then the document keeps no times at all: none may be made up, not even out of the round folder.
        const stripped: boolean = seed % 7 === 0 && at === life.documents.length - 1;
        const document: Run = stripped ? withoutTimes(stored) : stored;
        const where: string = `seed ${String(seed)}, document ${String(at)}${stripped ? " (no times)" : ""}`;
        const id = `r-${String(seed)}-${String(at)}${stripped ? "-bare" : ""}`;
        const dir = join(home, "runs", id);
        const raw = document as unknown as Raw;
        const about: About = { harness: "standin", depth: 1, createdAtMs: isMs(raw["startedAtMs"]) ? raw["startedAtMs"] : 0 };
        createStore(dir, about, document, []);
        const seen = view(document);

        // A run at work prints in its round folder; a run that is over does not read it, so a newer file there is no change.
        const recorded = recordedIn(document);
        const newest = recorded.length === 0 ? 1_700_000_000_000 : Math.max(...recorded);
        if (isMs(raw["startedAtMs"]) && (seen.state !== "over" || at % 2 === 0)) {
          const older = newest - 60_000;
          // A file system keeps parts of a millisecond, and no reply has them.
          const newer = newest + 60_000.75;
          const last = seed % 2 === 0 ? "b#0" : "command.c%230%2Fexec.out";
          plant(dir, seen.state === "over" || at % 3 === 0 ? [["a#0", older], [last, newer]] : [["a#0", older]], seed + at);
          met.planted += 1;
        }

        const status: Status = { run: id, about, state: seen.state, driven: true, view: seen, revision: 0 };
        const line = lineOf(status) as unknown as Raw;
        assert.ok(!("unreadable" in line), `${where}: the line of list is unreadable: ${JSON.stringify(line)}`);
        const shown = brief(status, dir, document) as unknown as Raw;
        const full = detailed(status, dir, document) as unknown as { startedAtMs?: number; changedAtMs?: number; endedAtMs?: number; view: { steps: readonly Raw[] } };

        assert.equal(seen.state === "over", document.ended !== undefined, `${where}: the document and its view disagree on whether it is over`);
        if (seen.state === "over") met.over += 1;
        else if (seen.state === "held") met.held += 1;
        else met.running += 1;
        if (stripped) met.stripped += 1;

        const want = expectedTimes(document, dir);
        judgeTimes(`${where}: list`, line, want, seen.state === "over");
        judgeTimes(`${where}: status`, shown, want, seen.state === "over");
        judgeTimes(`${where}: status --detail`, full as unknown as Raw, want, seen.state === "over");
        assert.deepEqual(timesIn(line), timesIn(shown), `${where}: list and status disagree`);
        assert.deepEqual(timesIn(full as unknown as Raw), timesIn(shown), `${where}: status --detail and status disagree`);

        const instants = new Set(recorded);
        const steps = shown["steps"] as Record<string, Raw>;
        const detailSteps = new Map(full.view.steps.map((step) => [String(step["id"]), step]));
        for (const step of seen.steps) {
          const row = steps[step.id] as Raw | undefined;
          const detail = detailSteps.get(step.id);
          assert.ok(row !== undefined && detail !== undefined, `${where}: step ${step.id} is missing`);
          const carried = [("startedAtMs" in step ? step.startedAtMs : undefined), ("endedAtMs" in step ? step.endedAtMs : undefined)];
          assert.deepEqual([row["startedAtMs"], row["endedAtMs"]], carried, `${where}: step ${step.id} of status is not its record's times`);
          assert.deepEqual([detail["startedAtMs"], detail["endedAtMs"]], carried, `${where}: step ${step.id} of status --detail is not its record's times`);
          for (const ms of carried) if (ms !== undefined) assert.ok(instants.has(ms), `${where}: step ${step.id} names ${String(ms)}, which the document does not record`);
          if (carried[0] !== undefined && carried[1] !== undefined) assert.ok(carried[0] <= carried[1], `${where}: step ${step.id} ends before it starts`);
          const ended = want.endedAtMs;
          if (ended !== undefined) for (const ms of carried) if (ms !== undefined) assert.ok(ms <= ended, `${where}: step ${step.id} names ${String(ms)} after the run ended at ${String(ended)}`);
        }
      }
    }
  } finally {
    if (was === undefined) delete process.env["WEEF_HOME"];
    else process.env["WEEF_HOME"] = was;
  }
  assert.ok(ran > CASES * 0.9, `only ${String(ran)} of ${String(CASES)} graphs ran`);
  if (CASES >= 20) {
    assert.ok(met.over > 0 && met.held + met.running > 0, `the cases never met both an over and a run at work: ${JSON.stringify({ ...met, verdicts: [...met.verdicts] })}`);
    assert.ok(met.items > 0, "the cases never met a fan-out, so no item's time was read");
    assert.ok(met.stripped > 0 && met.planted > 0, `the cases never met a document with no times or a round folder: ${JSON.stringify({ ...met, verdicts: [...met.verdicts] })}`);
  }
});

/** The same document with its times gone: the run is still read, and none of the three replies may say one. */
function withoutTimes(document: Run): Run {
  const raw = structuredClone(document) as unknown as Raw;
  delete raw["startedAtMs"];
  delete raw["endedAtMs"];
  raw["times"] = {};
  return raw as unknown as Run;
}
