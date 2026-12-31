// A stored document read or woken again is not parsed again, and its record files are not written again
// while their text stands in the file; a changed document is read and written anew, and a file that an agent spoiled is put right.
import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { localFiles } from "../src/local-files.ts";
import { parse, toGraph } from "../src/grammar/parse.ts";
import { encodeWave } from "../src/engine/run-state.ts";
import { recordFiles } from "../src/engine/run-dir.ts";
import type { JsonValue } from "../src/grammar/types.ts";
import { gauntletCase, genWave, rng } from "./support/gen.ts";

const CASES = 36;
const SEED = 20261231;
const BASE = mkdtempSync(join(tmpdir(), "weef-prop-kept-"));
after(() => { rmSync(BASE, { recursive: true, force: true }); });

type Kept = { readonly ino: number; readonly mtimeMs: number; readonly text: string };
function treeOf(dir: string): Map<string, Kept> {
  const out = new Map<string, Kept>();
  for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    const target = join(dir, name);
    const stat = statSync(target);
    if (stat.isFile()) out.set(name, { ino: stat.ino, mtimeMs: stat.mtimeMs, text: readFileSync(target, "utf8") });
  }
  return out;
}

test(`a stored document is typed once and its record files are written only when their text moves (${String(CASES)} seeded cases)`, () => {
  let withFiles = 0;
  let fileCount = 0;
  const ways = new Set<number>();
  for (let i = 0; i < CASES; i += 1) {
    const seed = (SEED + i * 7919) >>> 0;
    const size = 3 + (i % 16);
    const { graph } = gauntletCase(seed, size);

    const document = parse(graph).document;
    assert.ok(document !== undefined, `seed ${String(seed)}: a generated graph parses to a document`);
    const typed = toGraph(document);
    assert.equal(toGraph(document), typed, `seed ${String(seed)}: asking for the typed graph of the same frozen document again re-parses it`);

    const copy = parse(structuredClone(graph)).document;
    assert.ok(copy !== undefined, `seed ${String(seed)}: a copied graph parses to its own document`);
    const copied = toGraph(copy);
    assert.notEqual(copied, typed, `seed ${String(seed)}: another document is typed on its own`);
    assert.deepEqual(copied, typed, `seed ${String(seed)}: a separately read document types to the same graph`);

    const altered = structuredClone(graph) as { [key: string]: JsonValue };
    altered["name"] = `changed ${String(seed)}`;
    const alteredDoc = parse(altered).document;
    assert.ok(alteredDoc !== undefined, `seed ${String(seed)}: a changed graph parses to a document`);
    const changed = toGraph(alteredDoc);
    assert.notEqual(changed, typed, `seed ${String(seed)}: a changed document keeps the old typed graph`);
    assert.equal(changed.name, `changed ${String(seed)}`, `seed ${String(seed)}: a changed document is typed anew`);
    assert.equal(typed.name, graph["name"], `seed ${String(seed)}: the original typed graph stands`);

    const { wave } = genWave(rng((seed ^ 0x51ed_2704) >>> 0), size);
    const files = recordFiles(encodeWave(wave), wave.graph);
    const dir = join(BASE, `case-${String(i)}`);
    const handle = localFiles(dir);
    handle.fill({ files, prompts: [] });
    if (files.length === 0) continue;
    withFiles += 1;
    fileCount += files.length;

    const first = treeOf(dir);
    handle.fill({ files: files.map((one) => ({ ...one })), prompts: [] });
    const second = treeOf(dir);
    assert.deepEqual([...second.keys()].sort(), [...first.keys()].sort(),
      `seed ${String(seed)}: a second wake changed the file set`);
    for (const [path, was] of first) {
      const now = second.get(path);
      assert.ok(now !== undefined, `seed ${String(seed)}: ${path} vanished`);
      assert.equal(now.text, was.text, `seed ${String(seed)}: ${path} bytes changed`);
      assert.equal(now.ino, was.ino, `seed ${String(seed)}: ${path} was written again though its text stood`);
      assert.equal(now.mtimeMs, was.mtimeMs, `seed ${String(seed)}: ${path} was touched though its text stood`);
    }

    // An agent works beside these files and may spoil any of them: the next wake puts each right, and leaves the others as they are.
    const r = rng(seed);
    const spoiled = new Set(files.filter(() => r.chance(0.5)).map(({ path }) => path));
    for (const path of spoiled) {
      const at = join(dir, path);
      const how = r.int(4);
      if (how === 0) writeFileSync(at, "");
      else if (how === 1) writeFileSync(at, `${readFileSync(at, "utf8").slice(0, -2)}x\n`);
      else rmSync(at);
      if (how === 3) symlinkSync("/dev/zero", at);
      ways.add(how);
    }
    handle.fill({ files, prompts: [] });
    for (const [path, was] of second) {
      const at = join(dir, path);
      assert.ok(lstatSync(at).isFile(), `seed ${String(seed)}: ${path} is a link after an agent put one there`);
      assert.equal(readFileSync(at, "utf8"), was.text, `seed ${String(seed)}: ${path} is as an agent spoiled it`);
      if (!spoiled.has(path)) assert.equal(statSync(at).ino, was.ino, `seed ${String(seed)}: ${path} was written again beside a spoiled one`);
    }
    const mended = treeOf(dir);

    const target = files[0] as { readonly path: string; readonly text: string };
    const changedText = `${target.text}\n`;
    handle.fill({ files: files.map((one, at) => at === 0 ? { path: one.path, text: changedText } : one), prompts: [] });
    const third = treeOf(dir);
    assert.deepEqual([...third.keys()].sort(), [...first.keys()].sort(),
      `seed ${String(seed)}: a changed record changed the file set`);
    const moved = third.get(target.path);
    const stood = mended.get(target.path);
    assert.ok(moved !== undefined && stood !== undefined, `seed ${String(seed)}: ${target.path} is on disk`);
    assert.equal(moved.text, changedText, `seed ${String(seed)}: a changed record file was not written whole`);
    assert.notEqual(moved.ino, stood.ino, `seed ${String(seed)}: a changed record file was not written anew`);
    for (const [path, was] of mended) {
      if (path === target.path) continue;
      const now = third.get(path);
      assert.ok(now !== undefined, `seed ${String(seed)}: ${path} vanished after another record moved`);
      assert.equal(now.text, was.text, `seed ${String(seed)}: ${path} bytes changed beside another record`);
      assert.equal(now.ino, was.ino, `seed ${String(seed)}: ${path} was written again beside another record`);
    }
  }
  assert.equal(ways.size, 4, "some way to spoil a file was in no case");
  assert.ok(withFiles >= CASES / 2, `only ${String(withFiles)} of ${String(CASES)} generated cases carried record files`);
  console.log(`prop-kept: ${String(CASES)} cases, ${String(withFiles)} with ${String(fileCount)} record files (seed ${String(SEED)})`);
});
