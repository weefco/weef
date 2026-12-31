// Where weef keeps things on this machine: all under one folder, and a run is a folder in there named by its id.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import * as Result from "effect/Result";
import { because, Refused } from "./refused.ts";

/** A folder that only its owner may enter. */
const OWN = 0o700;

/** Makes a folder of weef's own, mode 0700 whatever the umask; an existing folder keeps its mode. */
export const makeDir = (dir: string): void => {
  mkdirSync(dir, { recursive: true, mode: OWN });
};

export const weefHome = (): string => resolve(process.env["WEEF_HOME"] || join(homedir(), ".weef"));
export const runsRoot = (): string => join(weefHome(), "runs");
export const libraryRoot = (): string => join(weefHome(), "library");
export const configFile = (): string => join(weefHome(), "config.json");
/** The seats that the agents of all runs share. */
export const poolFile = (): string => join(weefHome(), "seats.sqlite");
/** An empty file that is there while a session has news of its runs that it was not told. */
export const mailOf = (owner: string): string => join(weefHome(), "mail", encodeURIComponent(owner));

/** What is in the folder of a run. `seen` is the run dir that agents work in, and the rest is the host's. */
export const inRun = (dir: string) => ({ store: join(dir, "run.sqlite"), seen: join(dir, "run"), rounds: join(dir, "rounds"), log: join(dir, "driver.log") });

/** The file of one step's record in a run's folder, where the news and the replies point. */
export const nodeFile = (dir: string, step: string): string => join(inRun(dir).seen, "nodes", `${step}.json`);

/** Sorts by when it was made, and says of what. */
export function newRunId(name: string, nowMs: number): string {
  const at = new Date(nowMs).toISOString().replace(/[-:]/gu, "").replace("T", "-").slice(0, 15);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/gu, "-").slice(0, 40).replace(/^-|-$/gu, "") || "run";
  return `${at}-${slug}-${randomBytes(3).toString("hex")}`;
}

/** The folder of the run with this id, or nothing when there is none. */
export function runDirOf(id: string): string | undefined {
  const dir = join(runsRoot(), id);
  return /^[\w-]+$/u.test(id) && existsSync(inRun(dir).store) ? dir : undefined;
}

/** The ids of all runs, the newest first, or why the folder cannot be read. */
export function runIds(): Result.Result<readonly string[], Refused> {
  try {
    return Result.succeed(existsSync(runsRoot()) ? readdirSync(runsRoot()).sort().reverse().filter((id) => runDirOf(id) !== undefined) : []);
  } catch (why) {
    return Result.fail(new Refused(`${runsRoot()} cannot be read: ${because(why)}`, 2, "runs_unreadable"));
  }
}
