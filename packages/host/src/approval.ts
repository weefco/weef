/** A run starts or is amended only with a yes, by id, to each command of its graph: its `exec` steps and its gates' checks. */
import { createHash } from "node:crypto";
import * as Result from "effect/Result";
import type { Run } from "@weefco/weef-core";
import { isObject } from "./json.ts";
import { Refused } from "./refused.ts";

/** What every command gets of the variables here; the last two say which run it is of. */
const GIVEN = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TZ", "WEEF_RUN_DIR", "WEEF_RUN_ID"];

type Asked = { readonly argv: readonly string[]; readonly cwd?: string; readonly env?: readonly string[]; readonly stdin?: string; readonly check?: boolean };

/** A command as somebody allows it; anything else in it makes it another one, with another id. */
type Allowed = {
  readonly id: string;
  readonly argv: readonly string[];
  /** In the run dir. */
  readonly cwd: string;
  /** The names of all the variables it gets. */
  readonly env: readonly string[];
  readonly stdinSha256: string;
};

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

export const variablesOf = (names: readonly string[]): readonly string[] => [...new Set([...GIVEN, ...names])].sort();

export function allowedAs({ argv, cwd = "", env = [], stdin = "" }: Asked): Allowed {
  const what = { argv, cwd, env: variablesOf(env), stdinSha256: stdin === "" ? "" : sha256(stdin) };
  return { id: sha256(JSON.stringify(what)), ...what };
}

/** What a check gets in place of a list: all variables there are, as a graph cannot name those it needs. */
const ALL = "*";

/** The command that a step of a graph runs, or nothing for one that runs none. */
function askedBy(step: Readonly<Record<string, unknown>>): Asked | undefined {
  if (step["type"] === "gate") {
    const wait = step["wait"];
    const argv = isObject(wait) ? words(wait["until_argv"]) : [];
    return argv.length === 0 ? undefined : { argv, env: [ALL], check: true };
  }
  if (step["type"] !== "exec") return undefined;
  return {
    argv: words(step["argv"]), ...(typeof step["cwd"] === "string" ? { cwd: step["cwd"] } : {}), ...(typeof step["stdin"] === "string" ? { stdin: step["stdin"] } : {}),
    ...(Array.isArray(step["env"]) ? { env: words(step["env"]) } : {}),
  };
}

const stepsOf = (graph: Run["launch"]["graph"]): readonly Readonly<Record<string, unknown>>[] => Array.isArray(graph["nodes"]) ? (graph["nodes"] as readonly unknown[]).filter(isObject) : [];

/** The id that the command of this step is allowed by; where a program is found is no part of it. */
export function idIn(graph: Run["launch"]["graph"], step: string): string | undefined {
  const found = stepsOf(graph).find(({ id }) => id === step);
  const asked = found === undefined ? undefined : askedBy(found);
  return asked === undefined ? undefined : allowedAs(asked).id;
}

/** The variables that a command is to get and that are not set here. */
export const unset = (names: readonly string[]): readonly string[] => names.filter((name) => name !== ALL && !GIVEN.includes(name) && process.env[name] === undefined);

/** Nothing in an argument can pass for another one, or for the words around the command. */
const quoted = (word: string): string => /^[\w@%+=:./-]+$/u.test(word) ? word : JSON.stringify(word);

/** The type of the refusal; it names under `commands` the ids and the questions. */
export const NEEDED = "exec_approval_required";

type Open = Asked & { readonly id: string; readonly steps: string[] };

const question = ({ argv, cwd, env = [], stdin = "", steps }: Open, graph: string): string => [
  `${steps.length === 1 ? "step" : "steps"} ${steps.join(", ")} of the graph ${quoted(graph)} ${steps.length === 1 ? "runs" : "run"} this command: ${argv.map(quoted).join(" ")}`,
  ...(cwd === undefined ? [] : [`in ${quoted(cwd)}`]), ...(env.length === 0 ? [] : [env.includes(ALL) ? "with every variable there is, and again until it passes" : `with the values of ${env.join(", ")}`]),
  ...(stdin === "" ? [] : [`with this for its input: ${JSON.stringify(stdin)}`]),
].join(", ");

const words = (value: unknown): readonly string[] => Array.isArray(value) ? value.filter((word): word is string => typeof word === "string") : [];

/** The commands of a graph, for its run to keep; `said` has the ids whoever asks allows, `isKept` those the run has a yes to. */
export function allowedIn(
  graph: Run["launch"]["graph"],
  said: readonly string[] = [],
  isKept: (id: string) => boolean = () => false,
): Result.Result<readonly Allowed[], Refused> {
  const commands = new Map<string, Open>();
  for (const one of stepsOf(graph)) {
    const asked = askedBy(one);
    if (asked === undefined) continue;
    const step = String(one["id"]);
    const missing = unset(asked.env ?? []);
    if (missing.length > 0) {
      return Result.fail(new Refused(`step '${step}' hands its command ${missing.join(", ")}, which is not set here. Set it and try again. Nothing was written`, 2, "exec_env_missing", { step, missing }));
    }
    const { id } = allowedAs(asked);
    const same = commands.get(id);
    if (same === undefined) commands.set(id, { ...asked, id, steps: [step] });
    else same.steps.push(step);
  }
  const all = [...commands.values()];
  const open = all.filter(({ id }) => !said.includes(id) && !isKept(id)).map((one) => ({ approve: one.id, steps: one.steps, asks: question(one, String(graph["name"] ?? "")), argv: one.argv, check: one.check === true }));
  if (open.length > 0) {
    return Result.fail(new Refused(`nobody has allowed this yet: ${open.map(({ asks }) => asks).join("; ")}. Nothing was written`, 2, NEEDED, { commands: open }));
  }
  return Result.succeed(all.map(allowedAs));
}
