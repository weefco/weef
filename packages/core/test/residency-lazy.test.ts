// The residency law asks the host as it reads, not by walking every declared stable root and PATH directory before the graph is read.
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { corpusEnv } from "../../../parity/corpus-env.ts";
import { validate } from "../src/grammar/validate.ts";
import type { ValidateResult } from "../src/grammar/errors.ts";
import type { ValidateEnv } from "../src/grammar/env.ts";

const NO_ARGV: unknown = { name: "t", nodes: [{ id: "a", type: "agent", goal: "go" }] };

/** The graph that measured it: one gate waiting on one launch location, and nothing else to read. */
const gateOn = (argv: string): unknown => ({
  name: "t",
  nodes: [{ id: "g", type: "gate", wait: { until_argv: [argv] } }],
});

/** A host that answers the questions and records every one that was asked. */
function countingHost(): { readonly env: ValidateEnv; readonly asked: string[] } {
  const asked: string[] = [];
  const env: ValidateEnv = {
    ...corpusEnv({ argvStableRoots: ["/srv/cxd"], pathDirs: [] }),
    residency: {
      isResidentFile: (path) => {
        asked.push(path);
        return true;
      },
      isProgram: (path) => {
        asked.push(path);
        return true;
      },
      realpath: (path) => {
        asked.push(path);
        return path;
      },
      isLinkedWorktree: (dir) => {
        asked.push(dir);
        return false;
      },
    },
  };
  return { env, asked };
}

const pairKeys = (result: ValidateResult): string =>
  result.ok ? "accepted" : result.errors.map((e) => `${e.node ?? ""}\u0000${e.field}`).join("\n");

test("a graph that names no argv asks the host nothing at all", () => {
  const host = countingHost();
  const result = validate(NO_ARGV, host.env);
  assert.ok(result.ok, pairKeys(result));
  assert.deepEqual(host.asked, []);
});

test("a graph naming one launch location asks the paths of that one decision, not the roots", () => {
  const host = countingHost();
  const result = validate(gateOn("/srv/cxd/bin/probe"), host.env);
  assert.ok(result.ok, pairKeys(result));
  // The law's own questions: the literal, each declared root's resolution, and each parent for a linked worktree.
  assert.deepEqual(
    [...new Set(host.asked)].sort(),
    ["/bin", "/opt", "/sbin", "/srv", "/srv/cxd", "/srv/cxd/bin", "/srv/cxd/bin/probe", "/usr"],
    `the door asked ${String(host.asked.length)} questions: ${JSON.stringify(host.asked)}`,
  );
});

test("a launch location is answered when the law asks, not when the door opened", () => {
  const root = mkdtempSync(join(tmpdir(), "weef-residency-ask-"));
  try {
    mkdirSync(join(root, "bin"), { recursive: true });
    const named = join(root, "bin", "probe");
    writeFileSync(named, "#!/bin/sh\n");
    const env = corpusEnv({ argvStableRoots: [root], pathDirs: [] });
    // The file is removed before the law reaches it, so a door that snapshotted the tree would still report it resident.
    rmSync(named);
    const result = validate(gateOn(named), env);
    if (result.ok) assert.fail("a deleted launch location read resident");
    assert.ok(
      result.errors.some((e) => e.msg.includes("is not resident (missing: entrypoint absent or not a file at check time)")),
      JSON.stringify(result.errors),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
