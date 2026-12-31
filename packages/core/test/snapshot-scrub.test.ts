import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { addTmpRoot, scrub, setRepoRoot } from "../../../parity/snapshot/scrub.mjs";

test("a repo root scrubs a child path, and a path that merely shares its prefix does not", () => {
  setRepoRoot("/tmp/w");
  assert.equal(scrub("/tmp/w/a/b.ts"), "<REPO>/a/b.ts");
  assert.equal(scrub('["/tmp/wf-ci-venv/bin/python"]'), '["/tmp/wf-ci-venv/bin/python"]');
});

test("a root that ends the captured value is still a window", () => {
  setRepoRoot("/tmp/w");
  assert.equal(scrub('{"root":"/tmp/w"}'), '{"root":"<REPO>"}');
  assert.equal(scrub("tree /tmp/w\n"), "tree <REPO>\n");
});

test("a repo root opens a window only where a path begins", () => {
  setRepoRoot("/work");
  assert.equal(scrub("/work/packages/core/src/index.ts"), "<REPO>/packages/core/src/index.ts");
  assert.equal(scrub('{"cwd":"/work"}'), '{"cwd":"<REPO>"}');
  assert.equal(scrub("Your working directory is /weef-sim/work/after_th. Files go there."),
    "Your working directory is /weef-sim/work/after_th. Files go there.");
  assert.equal(scrub('{"cwd":"/weef-sim/work/step"}'), '{"cwd":"/weef-sim/work/step"}');
  assert.equal(scrub("see /opt/work/out.log"), "see /opt/work/out.log");
  assert.equal(scrub("relative ./work/x.ts"), "relative ./work/x.ts");
});

test("a root after a delimiter is still a window", () => {
  setRepoRoot("/work");
  assert.equal(scrub("(/work/a)"), "(<REPO>/a)");
  assert.equal(scrub("cwd=/work"), "cwd=<REPO>");
  assert.equal(scrub("file /work/a, /work/b"), "file <REPO>/a, <REPO>/b");
  assert.equal(scrub("tee >/work/a"), "tee ><REPO>/a");
});

test("a root at the start of a line inside JSON text is still a window", () => {
  setRepoRoot("/work");
  assert.equal(scrub(JSON.stringify({ goal: "Read these:\n/work/a\n\t/work/b" })),
    JSON.stringify({ goal: "Read these:\n<REPO>/a\n\t<REPO>/b" }));
});

test("a scratch root stops at the same boundary", () => {
  setRepoRoot("/tmp/w");
  addTmpRoot("/var/tmp/scratch-9k2");
  assert.equal(scrub("/var/tmp/scratch-9k2/store.sqlite"), "<TMP>/store.sqlite");
  assert.equal(scrub("/var/tmp/scratch-9k2f/store.sqlite"), "/var/tmp/scratch-9k2f/store.sqlite");
  assert.equal(scrub("/x/var/tmp/scratch-9k2/store.sqlite"), "/x/var/tmp/scratch-9k2/store.sqlite");
});

/**
 * What a released timer gate adds to the next prompt: its answer record in a ```json fence, one JSON level down, as
 * `parity/snapshot/index.mjs` hands it to `scrub`.
 */
const gateAnswerPrompt = (waitedS: number): string => JSON.stringify(
  "ship\n\n## Inputs\n\ngo\n```json\n"
  + `${JSON.stringify({ answer: "timer", waited_s: waitedS, _machine: true }, null, 2)}\n`
  + "```\n",
);

test("the same prompt at two clock readings scrubs to the same bytes", () => {
  setRepoRoot("/tmp/w");
  assert.equal(scrub(gateAnswerPrompt(1)), scrub(gateAnswerPrompt(2)));
  assert.match(scrub(gateAnswerPrompt(2)), /\\?"waited_s\\?": <WALL_S>/u);
  // A gate records `max(declared, floor(measured))` (`gateTimerReleased` in `gate-step.ts`).
  assert.equal(scrub(gateAnswerPrompt(0.5)), scrub(gateAnswerPrompt(1)));
});

test("rule 4 takes the measured wait and leaves every other number alone", () => {
  setRepoRoot("/tmp/w");
  assert.equal(scrub('{"wait_s": 1}'), '{"wait_s": 1}');
  assert.equal(scrub('{"max_waited_seconds": 12}'), '{"max_waited_seconds": 12}');
  assert.equal(scrub('{"waited_s": 2}'), '{"waited_s": <WALL_S>}');
  assert.equal(scrub('{"waited_s": 0.5}'), '{"waited_s": <WALL_S>}');
});

test("rule 6 takes the times of a run and leaves every other number alone", () => {
  setRepoRoot("/tmp/w");
  assert.equal(scrub('{"startedAtMs": 1798693326955}'), '{"startedAtMs": <AT_MS>}');
  assert.equal(scrub('{"changedAtMs": 1798693326955.5222}'), '{"changedAtMs": <AT_MS>}');
  assert.equal(scrub('{"endedAtMs": -1}'), '{"endedAtMs": <AT_MS>}');
  // As a baseline line keeps it: one JSON level down, its quotes escaped.
  assert.equal(scrub('\\"startedAtMs\\": 1798693326955,'), '\\"startedAtMs\\": <AT_MS>,');
  assert.equal(scrub('{"steps":{"a":{"endedAtMs":7}}}'), '{"steps":{"a":{"endedAtMs":<AT_MS>}}}');
  assert.equal(scrub('{"totalMs": 12}'), '{"totalMs": 12}');
  assert.equal(scrub('{"atMs": 3}'), '{"atMs": 3}');
});

const WALL_READING = /waited_s[\\"]+:\s*\d/u;
const AT_READING = /\w+AtMs[\\"]+:\s*-?\d/u;

test("no recorded baseline line holds a wall-measured wait or a time of a run", () => {
  const dir = new URL("../../../parity/snapshot/baseline/", import.meta.url);
  for (const file of readdirSync(dir, { encoding: "utf8" }).sort()) {
    for (const line of readFileSync(new URL(file, dir), "utf8").split("\n")) {
      if (line === "" || !(WALL_READING.test(line) || AT_READING.test(line))) continue;
      // A baseline file of 190 KB must not be the failure message.
      const at = line.indexOf(',"payload"');
      assert.fail(`parity/snapshot/baseline/${file} records a raw clock reading or a time of a run (${line.slice(0, at > 4 ? at : 60)}…): re-record it with rules 4 and 6 in force`);
    }
  }
  const prompts = readFileSync(new URL("prompts.jsonl", dir), "utf8");
  assert.ok(prompts.split("<WALL_S>").length - 1 >= 3,
    "the timer and check fixtures' recorded waits are scrubbed readings");
});
