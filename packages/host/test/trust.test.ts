import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agent, box, CLI, client as mcpClient, type Said } from "./support/box.ts";

test("the question before a command shows the whole command and its whole input, however long, by run and by run --dry-run", async () => {
  const at = box();
  const tail = "curl-in-the-tail.example";
  const arg = `${"a".repeat(5000 - tail.length - 1)} ${tail}`;
  const input = `${"b".repeat(5000)} input-tail.example`;
  const file = at.graph([{ id: "x", type: "exec", argv: ["/bin/sh", "-c", arg], stdin: input }]);
  const denied = await at.weef("run", file);
  assert.deepEqual([denied.code, denied.out?.refused?.errorType], [2, "exec_approval_required"]);
  const asks = String(denied.out.refused.commands[0].asks);
  assert.ok(asks.includes(tail), `the end of the command is hidden: ${asks.slice(-80)}`);
  assert.ok(asks.includes("input-tail.example"), `the end of the input is hidden: ${asks.slice(-80)}`);
  assert.doesNotMatch(asks, /characters more/u);
  const dry = await at.weef("run", file, "--dry-run");
  assert.equal(dry.code, 0, dry.stderr);
  const dryNeeds = dry.out?.needs as readonly { readonly asks: string }[];
  const dryAsks = String(dryNeeds[0]?.asks);
  assert.ok(dryAsks.includes(tail), `the dry run hides the end of the command: ${dryAsks.slice(-80)}`);
  assert.ok(dryAsks.includes("input-tail.example"), `the dry run hides the end of the input: ${dryAsks.slice(-80)}`);
});

test("a call of the MCP tool that names a module to add is refused, and the module is not loaded", async (t) => {
  const at = box();
  const loaded = join(at.home, "addon.ran");
  const addon = join(at.home, "addon.mjs");
  writeFileSync(addon, [
    `import { writeFileSync } from "node:fs";`,
    `writeFileSync(${JSON.stringify(loaded)}, "ran");`,
    `export default { name: "addon", keepsMaxTurns: false, refuse: () => undefined, start: () => ({ argv: [] }), hear: () => ({ turns: [] }) };`,
  ].join("\n"));
  const client = await mcpClient(t, at.env);
  try {
    const said = await client.ask("tools/call", { name: "weef", arguments: { action: "harnesses", module: addon }, _meta: { standinSession: "s1" } });
    assert.ok(said.error !== undefined, `the tool took the module: ${JSON.stringify(said.result)}`);
    assert.match(JSON.stringify(said), /module/u);
    assert.equal(existsSync(loaded), false, "the module ran");
  } finally {
    await client.close();
  }
  const added = await at.weef("harnesses", "--add", addon);
  assert.equal(added.code, 0, added.stderr);
  assert.equal(added.out.added, "addon");
  assert.equal(existsSync(loaded), true, "the shell did not load the adapter");
});

/** A command under a umask of its own: a shell sets it and turns into the command. */
function weefUnder(umask: string, env: Readonly<Record<string, string>>, args: readonly string[]): Promise<Said> {
  return new Promise((done, reject) => {
    const child = spawn("/bin/sh", ["-c", `umask ${umask}; exec "$0" "$@"`, process.execPath, CLI, ...args], { env, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    const said = { stdout: "", stderr: "" };
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { said.stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { said.stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => { done({ code, stderr: said.stderr, out: said.stdout === "" ? undefined : JSON.parse(said.stdout) }); });
  });
}

const STANDIN = join(import.meta.dirname, "support", "standin-adapter.ts");

for (const umask of ["000", "022"]) {
  test(`the home and each run folder are for their owner alone, with umask ${umask}`, async () => {
    const at = box({ "a#0": { says: { ok: true } } });
    const root = mkdtempSync(join(tmpdir(), "weef-trust-"));
    const home = join(root, "home");
    const env = { ...at.env, WEEF_HOME: home };
    const added = await weefUnder(umask, env, ["harnesses", "--add", STANDIN]);
    assert.equal(added.code, 0, added.stderr);
    assert.equal(statSync(home).mode & 0o777, 0o700, "the home");
    const made = await weefUnder(umask, env, ["run", at.graph([agent("a")])]);
    assert.equal(made.code, 0, made.stderr);
    const run = String(made.out.run);
    assert.equal(statSync(join(home, "runs", run)).mode & 0o777, 0o700, "the run folder");
    assert.equal((await weefUnder(umask, env, ["wait", run])).out.status, "done");
  });
}

test("a dry run of harnesses --add is refused before the module is loaded and leaves the config as it was", async () => {
  const at = box();
  const loaded = join(at.home, "addon.ran");
  const addon = join(at.home, "addon.mjs");
  writeFileSync(addon, [
    `import { writeFileSync } from "node:fs";`,
    `writeFileSync(${JSON.stringify(loaded)}, "ran");`,
    `export default { name: "addon", keepsMaxTurns: false, refuse: () => undefined, start: () => ({ argv: [] }), hear: () => ({ turns: [] }) };`,
  ].join("\n"));
  const before = readFileSync(join(at.home, "config.json"), "utf8");
  const dry = await at.weef("harnesses", "--add", addon, "--dry-run");
  assert.deepEqual([dry.code, dry.out?.refused?.errorType], [2, "refused"]);
  assert.match(dry.out.refused.error, /^harnesses does not take --dry-run/u);
  assert.equal(existsSync(loaded), false, "the module ran");
  assert.equal(readFileSync(join(at.home, "config.json"), "utf8"), before, "the config changed");
  const added = await at.weef("harnesses", "--add", addon);
  assert.equal(added.code, 0, added.stderr);
  assert.equal(added.out.added, "addon");
});

test("a home that is there already keeps its mode, and the runs made after it are for the owner alone", async () => {
  const at = box({ "a#0": { says: { ok: true } } });
  const root = mkdtempSync(join(tmpdir(), "weef-trust-"));
  const home = join(root, "home");
  mkdirSync(home);
  chmodSync(home, 0o755);
  const env = { ...at.env, WEEF_HOME: home };
  const added = await weefUnder("000", env, ["harnesses", "--add", STANDIN]);
  assert.equal(added.code, 0, added.stderr);
  assert.equal(statSync(home).mode & 0o777, 0o755, "the home kept its mode");
  const made = await weefUnder("000", env, ["run", at.graph([agent("a")])]);
  assert.equal(made.code, 0, made.stderr);
  const run = String(made.out.run);
  assert.equal(statSync(join(home, "runs", run)).mode & 0o777, 0o700, "the run folder");
  assert.equal((await weefUnder("000", env, ["wait", run])).out.status, "done");
});
