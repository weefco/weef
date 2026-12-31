import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import claude from "../../../adapters/claude/src/index.ts";
import codex from "../../../adapters/codex/src/index.ts";
import pi from "../../../adapters/pi/src/index.ts";
import { agent, box, driversOf, until } from "./support/box.ts";

test("each adapter names the variable by which its program finds its home", () => {
  assert.deepEqual([claude.home, codex.home, pi.home], ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR"]);
});

const CLAUDE = join(import.meta.dirname, "../../../adapters/claude/src/index.ts");
const SESSION = "11111111-1111-4111-8111-111111111111";

/** A box whose `claude` on PATH prints what its adapter reads, and writes the CLAUDE_CONFIG_DIR it was started with to a log. */
function boxWithClaude() {
  const at = box({}, { harnesses: { claude: { module: CLAUDE } } });
  const bin = join(at.home, "bin");
  mkdirSync(bin);
  const log = join(at.home, "homes.log");
  const program = join(bin, "claude.mjs");
  const answer = JSON.stringify("```json\n{\"ok\": true}\n```");
  writeFileSync(program, [
    `import { appendFileSync, readFileSync } from "node:fs";`,
    `readFileSync(0, "utf8");`,
    `appendFileSync(${JSON.stringify(log)}, \`\${JSON.stringify(process.env.CLAUDE_CONFIG_DIR ?? null)}\\n\`);`,
    `const say = (line) => process.stdout.write(\`\${JSON.stringify(line)}\\n\`);`,
    `say({ type: "system", subtype: "init", session_id: "${SESSION}" });`,
    `say({ type: "assistant", session_id: "${SESSION}", message: { model: "m", id: "msg_1", content: [{ type: "text", text: ${answer} }], usage: { input_tokens: 1, output_tokens: 1 } } });`,
    `say({ type: "result", subtype: "success", is_error: false, session_id: "${SESSION}", result: "ok", usage: { input_tokens: 1, output_tokens: 1 } });`,
  ].join("\n"));
  const wrapper = join(bin, "claude");
  writeFileSync(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${program}' "$@"\n`);
  chmodSync(wrapper, 0o755);
  at.env["PATH"] = `${bin}:${at.env["PATH"] ?? ""}`;
  return { at, log };
}

/** A run that holds at a gate, and is then released by a shell that has `env` for its own. The values of CLAUDE_CONFIG_DIR that its agent saw. */
async function releasedRun(at: ReturnType<typeof box>, log: string, env: Readonly<Record<string, string>>): Promise<readonly (string | null)[]> {
  const run = await at.start([{ id: "go", type: "gate", question: "Go?", options: ["yes", "no"] }, agent("a", { after: ["go"] })]);
  assert.equal((await at.ok("wait", run)).status, "held");
  await until(() => driversOf(run), (pids) => pids.length === 0);
  const released = await at.weefAs(env, "release", run, "go", "yes");
  assert.equal(released.code, 0, released.stderr);
  assert.equal((await at.ok("wait", run)).status, "done");
  return readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string | null);
}

test("an agent that a later shell drives on is started with the home its run was started with", async () => {
  const { at, log } = boxWithClaude();
  const [first, other] = [join(at.home, "first"), join(at.home, "other")];
  mkdirSync(first);
  mkdirSync(other);
  at.env["CLAUDE_CONFIG_DIR"] = first;
  assert.deepEqual(await releasedRun(at, log, { CLAUDE_CONFIG_DIR: other }), [first]);
});

test("an agent that a later shell drives on is started without the home of that shell when the run was started without one", async () => {
  const { at, log } = boxWithClaude();
  delete at.env["CLAUDE_CONFIG_DIR"];
  const other = join(at.home, "other");
  mkdirSync(other);
  assert.deepEqual(await releasedRun(at, log, { CLAUDE_CONFIG_DIR: other }), [null]);
});
