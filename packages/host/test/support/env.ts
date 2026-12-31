// The environment of whatever a test starts: the one of this machine, without the variables of a session and of a run.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { sessionVariables } from "../../src/harnesses.ts";

/** The variables by which a harness installed here finds the session around it, asked of the adapters beside the host in a home
 *  with no config. */
const home = process.env["WEEF_HOME"];
const empty = mkdtempSync(join(tmpdir(), "weef-env-"));
process.env["WEEF_HOME"] = empty;
export const sessionNames = await Effect.runPromise(sessionVariables).finally(() => {
  if (home === undefined) delete process.env["WEEF_HOME"];
  else process.env["WEEF_HOME"] = home;
  rmSync(empty, { recursive: true, force: true });
});

export const bareEnv = (): Record<string, string> => {
  const env: Record<string, string> = { ...process.env as Record<string, string> };
  for (const name of [...sessionNames, "WEEF_RUN", "WEEF_SEAT", "WEEF_HOME"]) delete env[name];
  return env;
};
