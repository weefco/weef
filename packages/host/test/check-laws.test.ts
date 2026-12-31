import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as Effect from "effect/Effect";
import type { Probe } from "@weefco/weef-core";
import { runCheck } from "../src/exec.ts";
import { agent, box, lives, until } from "./support/box.ts";

const dir = mkdtempSync(join(tmpdir(), "weef-check-laws-"));
let nth = 0;

const attempt = async (script: string, timeoutS: number): Promise<{ readonly lastExit: number | null; readonly stdoutTail: string; readonly stderrTail: string; readonly ms: number }> => {
  const id = `go/check${nth += 1}`;
  const started = Date.now();
  const end = await Effect.runPromise(runCheck(dir, { id, gate: "go" as Probe["gate"], argv: ["/bin/sh", "-c", script], cwd: join(dir, "work"), timeoutS }));
  return { ...end, ms: Date.now() - started };
};

/** Starts a helper in a session of its own, writes its pid down and ends. */
const OWN_SESSION = "const c = require('node:child_process').spawn('sleep', ['11'], { detached: true, stdio: 'inherit' }); require('node:fs').writeFileSync(process.argv[1], String(c.pid)); c.unref()";

const CASES: readonly { readonly name: string; readonly script: (pid: string) => string; readonly inGroup: boolean; readonly printed: boolean }[] = [
  { name: "a helper in its group", script: (pid) => `sleep 11 & echo $! > '${pid}'; echo started; wait`, inGroup: true, printed: true },
  { name: "a helper that ignores SIGTERM", script: (pid) => `sleep 11 & echo $! > '${pid}'; trap '' TERM; wait`, inGroup: true, printed: false },
  { name: "a helper in a session of its own", script: (pid) => `'${process.execPath}' -e "${OWN_SESSION}" '${pid}'; echo started; sleep 11`, inGroup: false, printed: true },
];

for (const { name, script, inGroup, printed } of CASES) {
  test(`a check out of time ends at its bound with ${name}`, async (t) => {
    const pidFile = join(dir, `helper${nth + 1}.pid`);
    t.after(() => {
      try {
        process.kill(Number(readFileSync(pidFile, "utf8").trim()), "SIGKILL");
      } catch {
        // It already ended, as it should.
      }
    });
    const end = await attempt(script(pidFile), 2);
    // The kill is what ended the wait, not the grace of two seconds that follows it.
    assert.ok(end.ms < 4000, `the check returned after ${String(end.ms)}ms, past its 2s bound`);
    assert.equal(end.lastExit, null, "a check killed for its own timeout reports no exit code");
    assert.equal(end.stderrTail, "check timed out after 2s");
    assert.equal(end.stdoutTail, printed ? "started\n" : "", "what the check printed before it was killed is kept");
    if (inGroup) {
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      assert.ok(pid > 0, "the helper named itself, so the check below is not a no-op");
      await until(() => lives(pid), (alive) => !alive);
    }
  });
}

test("what a check printed is kept to its last 400 characters, and none of them is cut in half", async () => {
  const wide = await attempt(`'${process.execPath}' -e "process.stdout.write('\\u{1F600}'.repeat(900) + 'abc'); process.stderr.write('x' + '\\u{1F600}'.repeat(200) + 'abc')"`, 20);
  assert.equal(wide.lastExit, 0, wide.stderrTail);
  assert.equal(wide.stdoutTail, `${"\u{1F600}".repeat(397)}abc`);
  assert.equal(wide.stderrTail, `x${"\u{1F600}".repeat(200)}abc`);
});

const REFUSED: readonly { readonly name: string; readonly nodes: readonly object[]; readonly root?: object; readonly args: readonly string[]; readonly says: RegExp }[] = [
  { name: "a graph that is not a valid graph", nodes: [agent("a", { after: ["zzz"] })], args: [], says: /graph invalid/u },
  { name: "a {run.KEY} where the door cannot render it", nodes: [{ id: "g", type: "gate", wait: { until_argv: ["/bin/sh", "-c", "echo {run.KEY}"] } }], args: [], says: /unbound_run_ref|never rendered|argv/u },
  { name: "a run_context contract with no value bound", nodes: [agent("a", { goal: "On {run.TOPIC}." })], root: { run_context: { required: ["TOPIC"] } }, args: [], says: /missing_run_context_keys/u },
  { name: "a model that is not provider/model", nodes: [agent("a")], args: ["--model", "nosuch"], says: /a model is named <provider>\/<model>/u },
  { name: "a harness this machine does not have", nodes: [agent("a")], args: ["--on", "nosuch"], says: /has no harness 'nosuch'/u },
  { name: "a params contract whose pin is unbound", nodes: [agent("a", { goal: "On {run.TOPIC}." })], root: { params: { TOPIC: { kind: "pin" } } }, args: [], says: /params contract/u },
];

for (const { name, nodes, root = {}, args, says } of REFUSED) {
  test(`a launch refused for ${name} leaves no run folder, store, or lane taken`, async () => {
    const at = box();
    const refused = await at.weef("run", at.graph(nodes, root), "--lane-key", "crew", ...args);
    assert.deepEqual([refused.code, at.runs()], [2, []], `${refused.stderr}${JSON.stringify(refused.out)}`);
    assert.match(`${refused.stderr}${JSON.stringify(refused.out)}`, says);
    const lane = await at.weef("status", "--lane-key", "crew");
    assert.deepEqual([lane.code, lane.out?.refused?.errorType], [2, "lane_unused"], "the lane names no run");
    const goes = await at.weef("run", at.graph([agent("a")]), "--lane-key", "crew");
    assert.equal(goes.code, 0, `${goes.stderr}${JSON.stringify(goes.out)}`);
    assert.equal((await at.ok("wait", String(goes.out.run))).status, "done");
  });
}

test("a refused launch inside a run is refused as too deep and leaves nothing", async () => {
  const at = box({});
  const refused = await at.weefAs({ WEEF_RUN: "no-such-run" }, "run", at.graph([agent("a")]), "--lane-key", "crew");
  assert.deepEqual([refused.code, refused.out?.refused?.errorType, at.runs()], [2, "too_deep", []], `${refused.stderr}`);
  const lane = await at.weef("status", "--lane-key", "crew");
  assert.deepEqual([lane.code, lane.out?.refused?.errorType], [2, "lane_unused"]);
});
