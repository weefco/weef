import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { agent, box, driversOf, lives, until } from "./support/box.ts";

const STANDIN = join(import.meta.dirname, "support/standin-adapter.ts");

test("`tick` counts only the drivers it started, and names the rest with the reason", async () => {
  const at = box({ "a#0": { says: { ok: true }, waitsFor: "a" } });
  const run = await at.start([agent("a")]);
  await until(async () => (await at.weef("status", run)).out.steps.a.state as string, (state) => state === "running");
  const [driver = 0] = driversOf(run);
  process.kill(driver, "SIGKILL");
  await until(() => lives(driver), (is) => !is);
  // A harness that cannot be loaded makes every new driver leave before it takes the run.
  at.file("config.json", { harnesses: { standin: { module: join(at.home, "no-such-adapter.ts") } }, seats: 0 });
  const { code, out: said } = await at.weef("tick");
  assert.equal(code, 4, `${String(code)}: ${JSON.stringify(said)}`);
  assert.equal(said.going, 1);
  assert.deepEqual(said.started, []);
  assert.equal(said.refused.length, 1, JSON.stringify(said));
  assert.equal(said.refused[0].run, run);
  assert.match(said.refused[0].reason, /the driver of run .* has given up/u);
  assert.deepEqual(driversOf(run), [], "nothing drives it");
  at.file("config.json", { harnesses: { standin: { module: STANDIN } }, seats: 0 });
  assert.deepEqual(await at.ok("tick"), { going: 1, started: [run] });
  at.file("a.go", "");
  assert.equal((await at.ok("wait", run)).status, "done");
});
