// A child that drives one run: each seat's round folder is named among its arguments, as a round's process would have it,
// and holds its pid, so the pool sees its seat as live until the child is gone.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import * as Effect from "effect/Effect";
import type { PromptLaunch, Want } from "@weefco/weef-core";
import { seatsOf, type Pool } from "../../src/seats.ts";
import { takeDuty } from "../../src/store.ts";

type Spec = {
  readonly keys: readonly string[];
  readonly cap: number;
  readonly paceMs: number;
  readonly lender?: string;
  readonly workMs: number;
  readonly journal: string;
};
const dir = process.argv[2] ?? "";
const spec = JSON.parse(process.argv[3] ?? "{}") as Spec;
const roundDirs = process.argv.slice(4);
const roundOf = new Map(spec.keys.map((key, at) => [key, roundDirs[at] ?? `${dir}/rounds/${key}#0/1`]));
const roundDir = (promptId: string): string => `${dir}/rounds/${promptId}`;
/** Only `prompts` and `queued` are read by the pool. */
const wantOf = (keys: readonly string[], queued: readonly { readonly key: string; readonly sinceMs: number }[]): Want =>
  ({
    prompts: keys.map((key) => ({ id: `${key}#0/1`, key, text: "", launch: {} as PromptLaunch })),
    queued, waiting: [], probes: [], gates: [], held: false, records: {}, files: [],
  }) as Want;
const note = (event: string, key: string): void => { appendFileSync(spec.journal, `${JSON.stringify({ at: Date.now(), event, key, dir })}\n`); };

const since = new Map<string, number>();
const asked = new Set<string>();
const working = new Map<string, number>();
const done = new Set<string>();

async function work(): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (Date.now() > deadline) throw new Error(`the driver of ${dir} waited too long`);
    const now = Date.now();
    for (const [key, until] of working) if (until <= now) { working.delete(key); done.add(key); note("end", key); }
    if (done.size === spec.keys.length) return;
    const resting = spec.keys.filter((key) => !working.has(key) && !done.has(key));
    for (const key of resting) since.set(key, since.get(key) ?? now);
    const pool: Pool = {
      dir, roundDir, lender: spec.lender, cap: () => spec.cap, paceMs: spec.paceMs,
    };
    const got = seatsOf(pool)(wantOf([...working.keys()], resting.map((key) => ({ key, sinceMs: since.get(key) ?? now }))));
    // From here on it has its place in the line.
    for (const key of resting) if (!asked.has(key)) { asked.add(key); note("asked", key); }
    for (const key of got) {
      if (working.has(key) || done.has(key)) continue;
      working.set(key, Date.now() + spec.workMs);
      note("start", key);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

mkdirSync(dir, { recursive: true });
for (const round of roundOf.values()) {
  mkdirSync(round, { recursive: true });
  writeFileSync(`${round}/pid`, String(process.pid));
}
const held = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const duty = yield* takeDuty(dir, "driver");
  if (!duty) return false;
  yield* Effect.promise(() => work());
  return true;
})));
if (!held) process.exitCode = 3;
