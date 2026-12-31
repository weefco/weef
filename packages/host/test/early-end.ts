import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agent, box } from "./support/box.ts";

type Forgetful = {
  readonly name: string;
  readonly module: string;
  readonly program: string;
  /** Its first line names the session. */
  readonly recording: string;
  /** The argument that goes before the id of a session to go on with. */
  readonly resumes: string;
  /** What the program says when it does not have that session. */
  readonly refusal: { readonly stdout: string } | { readonly stderr: string };
};

/** An agent that is ended at the first line it prints is asked again, and its run is done; its harness keeps no session without a reply. */
export async function isAskedAgain({ name, module, program, ...plan }: Forgetful): Promise<void> {
  const at = box({}, { harnesses: { [name]: { module } } });
  const planned = at.file("plan.json", plan);
  mkdirSync(join(at.home, "bin"));
  const file = join(at.home, "bin", program);
  writeFileSync(file, `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dirname, "support/forgetful.mjs")}' '${planned}' "$@"\n`);
  chmodSync(file, 0o755);
  at.env["PATH"] = `${join(at.home, "bin")}:${at.env["PATH"] ?? ""}`;
  const run = await at.start([agent("a")], "--on", name);
  const { out: { status, steps } } = await at.weef("wait", run);
  const resumed = readFileSync(`${planned}.log`, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as string[]).includes(plan.resumes));
  assert.deepEqual({ status, error: steps.a.error, resumed }, { status: "done", error: undefined, resumed: [false, false] }, "it was asked again in a session that its harness does not have");
}
