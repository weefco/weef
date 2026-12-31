import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { agent, box, driversOf, until } from "./support/box.ts";

type Start = { readonly harness: string; readonly key: string; readonly model?: string; readonly provider?: string };

test("a run goes on with the harness and the model it was started with after its driver dies at a gate and the config prefers others", async () => {
  const at = box({ "a#0": { says: {} } });
  const log = join(at.home, "starts.jsonl");
  // A harness that logs the module it was loaded from and the model it was asked for.
  const moduleOf = (name: string): string => {
    const path = join(at.home, `${name}.ts`);
    writeFileSync(path, `import { appendFileSync } from "node:fs";\n`
      + `import base from ${JSON.stringify(join(import.meta.dirname, "support", "standin-adapter.ts"))};\n`
      + `export default { ...base, name: ${JSON.stringify(name)}, start: (ask) => {\n`
      + `  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ harness: ${JSON.stringify(name)}, key: ask.agent.key, model: ask.agent.model, provider: ask.agent.provider }) + "\\n");\n`
      + `  return base.start(ask);\n} };\n`);
    return path;
  };
  const config = (on: string): void => { writeFileSync(join(at.home, "config.json"), JSON.stringify({ harnesses: { standin: { module: moduleOf("standin") }, other: { module: moduleOf("other") } }, on, seats: 0 })); };
  config("standin");
  const started = await at.weef("run", at.graph([{ id: "g", type: "gate", question: "Go?" }, agent("a", { after: ["g"] })]), "--model", "place/first");
  assert.equal(started.code, 0, started.stderr);
  const run = String(started.out.run);
  assert.equal((await at.ok("wait", run)).status, "held");
  await until(() => driversOf(run), (pids) => pids.length === 0);
  // The owner changes his mind about both, while the run waits.
  config("other");
  assert.equal((await at.weef("release", run, "g", "yes")).code, 0);
  assert.equal((await at.ok("wait", run)).status, "done");
  const starts = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Start);
  assert.deepEqual(starts, [{ harness: "standin", key: "a#0", model: "first", provider: "place" }], "the step went to the harness and the model the run was launched with");
});
