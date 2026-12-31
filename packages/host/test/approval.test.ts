import assert from "node:assert/strict";
import test from "node:test";
import { allowedIn } from "../src/approval.ts";

type Asked = { readonly argv: readonly string[]; readonly cwd?: string; readonly env?: readonly string[]; readonly stdin?: string };
type Row = { readonly approve: string; readonly steps: readonly string[]; readonly asks: string; readonly argv: readonly string[]; readonly check: boolean };

const graphOf = (asked: Asked, name = "g", step = "s"): Parameters<typeof allowedIn>[0] => ({
  name,
  nodes: [{
    id: step, type: "exec", argv: asked.argv, ...(asked.cwd === undefined || asked.cwd === "" ? {} : { cwd: asked.cwd }),
    ...(asked.env === undefined || asked.env.length === 0 ? {} : { env: asked.env }),
    ...(asked.stdin === undefined || asked.stdin === "" ? {} : { stdin: asked.stdin }),
  }],
}) as unknown as Parameters<typeof allowedIn>[0];

const rowOf = (asked: Asked): Row => {
  const needed = allowedIn(graphOf(asked));
  assert.ok(needed._tag === "Failure", "a command nobody allowed was allowed");
  assert.equal(needed.failure.type, "exec_approval_required");
  const row = (needed.failure.more as { readonly commands: readonly Row[] }).commands[0];
  assert.ok(row !== undefined);
  return row;
};

test("two commands with different ids are asked in different words, over argv, cwd, env and stdin", () => {
  // A deterministic PRNG over words chosen to provoke delimiter collisions: commas, spaces, quotes, backslashes and marker words.
  let seed = 0x5eed1234;
  const next = (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed;
  };
  const pick = (n: number): number => (next() >>> 16) % n;
  const chunks = ["a", "b", "ls", "in", "with", "the", "values", "of", "this", "for", "its", "input", ",", " ", "\"", "\\", "/x", ":", ";", "\n", "\t", "é", "-", "=", "@", "%", "+"];
  const word = (): string => Array.from({ length: 1 + pick(4) }, () => chunks[pick(chunks.length)] ?? "a").join("");
  const validEnv = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TZ", "WEEF_RUN_DIR", "WEEF_RUN_ID"];
  process.env["ALPHA"] = "set";
  process.env["BETA"] = "set";
  validEnv.push("ALPHA", "BETA");
  const asked = (): Asked => ({
    argv: Array.from({ length: 1 + pick(4) }, word),
    cwd: ["", "sub", word(), "/x"][pick(4)] ?? "",
    env: Array.from({ length: pick(3) }, () => validEnv[pick(validEnv.length)] ?? "ALPHA"),
    stdin: ["", word(), "x\n"][pick(3)] ?? "",
  });
  const seen = new Map<string, string>();
  for (let i = 0; i < 600; i += 1) {
    const one = asked();
    const row = rowOf(one);
    const previous = seen.get(row.asks);
    if (previous !== undefined) assert.equal(previous, row.approve, `two commands with different ids got one question: ${row.asks}`);
    seen.set(row.asks, row.approve);
  }
  // Each part of a command is named apart from the rest, also where two commands differ only there.
  for (const [one, other] of [
    [{ argv: ["ls", "a"] }, { argv: ["ls", "a"], cwd: "sub" }],
    [{ argv: ["ls", "a"] }, { argv: ["ls", "a"], env: ["ALPHA"] }],
    [{ argv: ["ls", "a"] }, { argv: ["ls", "a"], stdin: "x\n" }],
  ] as const) {
    const [first, second] = [rowOf(one), rowOf(other)];
    assert.notEqual(first.approve, second.approve);
    assert.notEqual(first.asks, second.asks);
  }
  // The comma that used to pass for a bare word: `ls a, in sub` was read as `ls a` in cwd `sub`.
  const comma = rowOf({ argv: ["ls", "a,", "in", "sub"] });
  const cwd = rowOf({ argv: ["ls", "a"], cwd: "sub" });
  assert.notEqual(comma.approve, cwd.approve);
  assert.notEqual(comma.asks, cwd.asks);
});

test("each row of commands tells the argv and whether it is a check", () => {
  const graph = {
    name: "g",
    nodes: [
      { id: "e", type: "exec", argv: ["/bin/echo", "hi"], env: ["PATH"] },
      { id: "g", type: "gate", question: "go?", options: ["yes"], wait: { until_argv: ["test", "-f", "/tmp/done"] } },
    ],
  } as unknown as Parameters<typeof allowedIn>[0];
  const needed = allowedIn(graph);
  assert.ok(needed._tag === "Failure");
  const rows = (needed.failure.more as { readonly commands: readonly Row[] }).commands;
  assert.deepEqual(rows.map(({ steps, argv, check }) => [steps, argv, check]), [
    [["e"], ["/bin/echo", "hi"], false],
    [["g"], ["test", "-f", "/tmp/done"], true],
  ]);
});
