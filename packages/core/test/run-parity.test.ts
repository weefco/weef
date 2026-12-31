import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fixtureNames, loadFixture, simulate } from "./support/simulate.ts";
import { diffRecorded } from "./support/observable.ts";

const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "parity", "run-fixtures");

for (const name of fixtureNames(FIXTURE_DIR)) {
  test(`fixture ${name}`, () => {
    const fixture = loadFixture(FIXTURE_DIR, name);
    assert.deepEqual(diffRecorded(simulate(fixture).trace, fixture.trace), []);
  });
}
