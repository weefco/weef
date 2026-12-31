import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { box } from "./support/box.ts";

const at = box({});
/** Runs `file` once its commands are approved, and answers the id of the run. */
const start = async (file: string): Promise<string> => {
  const approves = String((await at.weef("run", file)).out.refused.commands.map(({ approve }: { approve: string }) => approve).join(","));
  const ran = await at.weef("run", file, "--approve", approves);
  assert.equal(ran.code, 0, `${ran.stderr}${JSON.stringify(ran.out)}`);
  return String(ran.out.run);
};

test("a command that parses its output as json gets the whole of it, and a cut never splits a character", async () => {
  const json = at.file("big-json.json", { name: "big-json", nodes: [
    { id: "a", type: "exec", parse: "json", argv: ["/bin/sh", "-c", "printf '{\"x\":\"'; head -c 40000 /dev/zero | tr '\\000' a; printf '\"}\\n'"] },
  ] });
  const jsonRun = await start(json);
  const jsonDone = await at.weef("wait", jsonRun);
  const kept = JSON.parse(readFileSync(join(at.home, "runs", jsonRun, "run", "nodes", "a.json"), "utf8")) as { readonly output: { readonly x: string }; readonly stdout: string; readonly truncated: boolean };
  assert.deepEqual([kept.output.x.length, kept.stdout.length < 33_000, kept.truncated], [40_000, true, true], "what it printed is kept short beside the answer");

  // 36400 bytes of valid UTF-8: the head cut at byte 16384 and the tail cut at byte 20016 fall inside € and 😀.
  const utf8 = at.file("utf8.json", { name: "utf8", nodes: [
    { id: "a", type: "exec", argv: ["/bin/sh", "-c", "head -c 16383 /dev/zero | tr '\\000' a; printf '\\342\\202\\254'; head -c 3629 /dev/zero | tr '\\000' b; printf '\\360\\237\\230\\200'; head -c 16381 /dev/zero | tr '\\000' c"] },
  ] });
  const utfRun = await start(utf8);
  await at.weef("wait", utfRun);
  const record = JSON.parse(readFileSync(join(at.home, "runs", utfRun, "run", "nodes", "a.json"), "utf8")) as { readonly stdout: string; readonly stdout_bytes: number };
  const broken = (record.stdout.match(/\ufffd/gu) ?? []).length;

  assert.deepEqual(
    { json: [jsonDone.code, jsonDone.out.status, jsonDone.out.steps.a.errorClass], utf8: [record.stdout_bytes, broken] },
    { json: [0, "done", undefined], utf8: [36400, 0] },
  );
});

test("a command that parses its output as json is refused over the limit, and the error names it", async () => {
  const json = at.file("too-big.json", { name: "too-big", nodes: [
    { id: "a", type: "exec", parse: "json", argv: ["/bin/sh", "-c", "printf '{\"x\":\"'; head -c 1048600 /dev/zero | tr '\\000' a; printf '\"}\\n'"] },
  ] });
  const run = await start(json);
  const done = await at.weef("wait", run);
  assert.deepEqual([done.code, done.out.status, done.out.steps.a.errorClass], [1, "failed", "schema"]);
  assert.match(done.out.steps.a.error, /^parse:json failed: what the command printed is 1048609 bytes, more than the 1048576 bytes parse:json reads$/u);
});

test("a read_file that is parsed as json is whole up to the limit and refused over it", async () => {
  const write = (file: string, bytes: number): string => `{ printf '{"x":"'; head -c ${String(bytes - 8)} /dev/zero | tr '\\000' a; printf '"}'; } > '${file}'`;
  const graph = at.file("read-file.json", { name: "read-file", nodes: [
    { id: "exact", type: "exec", parse: "json", read_file: "exact.json", argv: ["/bin/sh", "-c", write("exact.json", 1_048_576)] },
    { id: "over", type: "exec", parse: "json", read_file: "over.json", argv: ["/bin/sh", "-c", write("over.json", 1_048_600)] },
  ] });
  const run = await start(graph);
  const done = await at.weef("wait", run);
  assert.deepEqual([done.out.steps.exact.state, done.out.steps.exact.errorClass], ["done", undefined]);
  assert.deepEqual([done.out.steps.over.state, done.out.steps.over.errorClass], ["failed", "schema"]);
  assert.match(done.out.steps.over.error, /^parse:json failed: read_file 'over\.json' is 1048600 bytes, more than the 1048576 bytes parse:json reads$/u);
});
