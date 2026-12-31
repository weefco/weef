// A step that is named wrongly in `after`, by one slip of the hand, is named rightly in the refusal, and the refusal never names a step that
// the graph does not have, or the step itself. The graphs are random; which names are too much alike to tell is counted here in edits.
import assert from "node:assert/strict";
import test from "node:test";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import { validate } from "../src/grammar/validate.ts";
import { rng, type Rng } from "./support/gen.ts";

const SEED = Number(process.env["GAUNTLET_SEED"] ?? "20261231") >>> 0;
const CASES = Number(process.env["GAUNTLET_CASES"] ?? "2000");
const env = corpusEnv({ argvStableRoots: [], residency: { residentFiles: [], realpaths: {}, linkedWorktrees: [] } });
const WORDS = ["build", "review", "publish", "collect", "answers", "notes", "check", "deploy", "write", "plan"];
const LETTERS = "abcdefghijklmnopqrstuvwxyz_0123456789";

function slip(r: Rng, name: string): string {
  const at = r.int(name.length - 1);
  const letter = LETTERS[r.int(LETTERS.length)] as string;
  return r.pick([
    name.slice(0, at) + name.slice(at + 1),
    name.slice(0, at) + letter + name.slice(at),
    name.slice(0, at) + letter + name.slice(at + 1),
    name.slice(0, at) + String(name[at + 1]) + String(name[at]) + name.slice(at + 2),
  ]);
}

/** How many letters have to be put in, taken out or changed to make one of the other. */
function edits(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, at) => at);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) next.push(Math.min((row[j] as number) + 1, (next[j - 1] as number) + 1, (row[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length] as number;
}

test("a step named with one slip in `after` is named rightly in the refusal", () => {
  const counts = { right: 0, alike: 0, far: 0 };
  for (let nth = 0; nth < CASES; nth += 1) {
    const seed = (SEED + nth * 7919) >>> 0;
    const r = rng(seed);
    const ids = [...new Set(Array.from({ length: 3 + r.int(8) }, () => {
      const word = r.pick(WORDS);
      // Never one word twice: a slip in the middle of `check_check` is nearer to `check` by the ratio that core uses.
      return r.chance(0.3) ? `${word}_${r.pick(WORDS.filter((one) => one !== word))}` : r.chance(0.3) ? `${word}${String(r.int(4))}` : word;
    }))];
    if (ids.length < 2) continue;
    const [own, meant] = [ids[ids.length - 1] as string, ids[r.int(ids.length - 1)] as string];
    const isFar = r.chance(0.1);
    const written = isFar ? "zzz" : slip(r, meant);
    if (ids.includes(written)) continue;
    const result = validate({ name: "t", nodes: ids.map((id) => ({ id, type: "agent", goal: "Do it.", ...(id === own ? { after: [written] } : {}) })) }, env);
    const what = `GAUNTLET_SEED=${String(seed)} GAUNTLET_CASES=1: '${written}' for '${meant}' among ${ids.join(", ")}`;
    assert.ok(!result.ok, what);
    const [row] = result.errors.filter(({ field }) => field === "after");
    const words = `references unknown 'after': ${written}`;
    assert.ok(row !== undefined && row.msg.startsWith(words), `${what}: ${String(row?.msg)}`);
    const hint = row.msg.slice(words.length);
    const named = [...hint.matchAll(/'([^']+)'/gu)].map(([, id]) => String(id));
    assert.match(hint, named.length === 0 ? /^$/u : /^: did you mean '[^']+'(?: or '[^']+')?\?$/u, what);
    for (const id of named) assert.ok(ids.includes(id) && id !== own, `${what}: names '${id}'`);
    if (isFar) { assert.deepEqual(named, [], what); counts.far += 1; continue; }
    // Two others that are as near as the right one, or nearly, may take its place: nobody can tell.
    const rivals = ids.filter((id) => id !== own && id !== meant && edits(id, written) <= 3).length;
    if (rivals >= 2) { counts.alike += 1; continue; }
    assert.ok(named.includes(meant), `${what}: names ${named.join(", ") || "none"}`);
    counts.right += 1;
  }
  if (CASES >= 2000) assert.ok(counts.right > 1000 && counts.far > 50, JSON.stringify(counts));
});

test("only the first ten different names get a hint, and each of them wherever it stands", () => {
  for (const wrong of [1, 9, 10, 11, 40]) {
    const steps = Array.from({ length: 80 }, (_, at) => ({ id: `review_module_${String(at)}_check`, type: "agent", goal: "Do it.", after: [`review-module-${String(at % wrong + 100)}-check`] }));
    const right = Array.from({ length: wrong }, (_, at) => ({ id: `review_module_${String(at + 100)}_check`, type: "agent", goal: "Do it." }));
    const result = validate({ name: "t", nodes: [...steps, ...right] }, env);
    assert.ok(!result.ok);
    const rows = result.errors.filter(({ field }) => field === "after").map(({ msg }) => msg);
    assert.equal(rows.length, 80, "each wrong name is refused wherever it stands");
    const hinted = rows.filter((msg) => msg.includes("did you mean"));
    assert.equal(new Set(hinted.map((msg) => msg.split(": ")[1])).size, Math.min(wrong, 10), `${String(wrong)} different names`);
    assert.deepEqual(rows.map((msg, at) => msg.includes("did you mean") === at % wrong < 10), rows.map(() => true));
    for (const msg of hinted) assert.match(msg, /'(review_module_\d+_check)'/u);
  }
});
