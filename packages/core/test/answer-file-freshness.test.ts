// An `answer.json` is adopted only if the attempt being harvested wrote it, and a harvest with no
// attempt start adopts nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanSite, deathSite, harvest } from "../src/engine/harvest.ts";
import type { Turn } from "../src/engine/evidence.ts";
import { ANSWER_FILE, localFiles } from "../src/local-files.ts";

const DIR = mkdtempSync(join(tmpdir(), "weef-answer-fresh-"));

/** A capture with no json fence in it, so only the disk can supply an answer. */
const SILENT: readonly Turn[] = [
  { role: "user", parts: [{ kind: "text", text: "get to work" }], answered: true, inputTokens: 0 },
  { role: "assistant", parts: [{ kind: "text", text: "I wrote it to disk." }], answered: true, inputTokens: 0 },
];

function workDirWith(answer: object, mtimeMs: number): string {
  const dir = mkdtempSync(join(DIR, "child-"));
  const file = join(dir, ANSWER_FILE);
  writeFileSync(file, JSON.stringify(answer));
  utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  return dir;
}

const ATTEMPT_START = Date.now();
const BEFORE = ATTEMPT_START - 120_000;
const AFTER = ATTEMPT_START + 5_000;

test("the answer file this attempt wrote is adopted, and the record says where the answer came from", () => {
  const harvested = harvest(SILENT, workDirWith({ n: "written" }, AFTER), deathSite(undefined, ATTEMPT_START), localFiles(DIR));
  assert.deepEqual(harvested.answer, { n: "written" }, "a fresh answer.json was not adopted");
  assert.equal(harvested.harvestSource, "workdir", "the harvest did not name the disk as its source");
  assert.equal(harvested.answerFile, JSON.stringify({ n: "written" }), "the adopted bytes were not recorded");
});

test("an answer file older than the attempt is ignored, whatever else the run has done since", () => {
  const stale = harvest(SILENT, workDirWith({ n: "previous attempt" }, BEFORE), deathSite(undefined, ATTEMPT_START), localFiles(DIR));
  assert.equal(stale.answer, undefined, "a previous attempt's answer.json was harvested as this attempt's");
  assert.equal("harvestSource" in stale, false, "a harvest that adopted nothing still named a source");
  assert.equal("answerFile" in stale, false, "the ignored file was still recorded as the adopted bytes");
});

test("a harvest with no attempt start to compare against adopts nothing at all", () => {
  const unanchored = harvest(SILENT, workDirWith({ n: "undated" }, AFTER), deathSite(undefined, undefined), localFiles(DIR));
  assert.equal(unanchored.answer, undefined,
    "an answer file with no attempt start behind it was adopted on the trust that it is current");
});

test("a file stamped at the instant the attempt began is this attempt's, not the last one's", () => {
  const sameInstant = harvest(SILENT, workDirWith({ n: "at the seam" }, ATTEMPT_START), deathSite(undefined, ATTEMPT_START), localFiles(DIR));
  assert.deepEqual(sameInstant.answer, { n: "at the seam" },
    "the freshness gate compared with `<=`, so the answer written as the round was admitted was thrown away");
});

test("the disk is read for a death, never for a settlement that spoke: the capture is the answer", () => {
  const settled = harvest(SILENT, workDirWith({ n: "left behind" }, AFTER), cleanSite(undefined, ATTEMPT_START), localFiles(DIR));
  assert.deepEqual(settled.answer, { result: "I wrote it to disk." },
    `a clean settlement harvested ${JSON.stringify(settled.answer)} off disk instead of off the capture`);
  assert.equal("harvestSource" in settled, false, "a harvest that read nothing still named a source");
});

test("an answer file with a broken character in it is not adopted, though it still parses: those are not the child's words", () => {
  const dir = mkdtempSync(join(DIR, "child-"));
  writeFileSync(join(dir, ANSWER_FILE), Buffer.concat([Buffer.from('{"n":"caf'), Buffer.from([0xc3]), Buffer.from('"}')]));
  assert.equal(harvest(SILENT, dir, deathSite(undefined, BEFORE), localFiles(DIR)).answer, undefined);
});
