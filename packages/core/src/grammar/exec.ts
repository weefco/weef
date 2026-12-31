import { pyList, pyRepr } from "../json.ts";
import { argvResidency } from "./argv.ts";
import type { NodeCtx } from "./edges.ts";
import type { GraphError } from "./errors.ts";
import { EXEC_PARSES } from "./types.ts";
import { declaredNonNull, isArr, isNum, isPyInt, isStr, nodeId } from "./wire.ts";

/** Seconds; a slower command belongs behind a gate that waits for it. */
const MOST_TIMEOUT_S = 300;
/** In characters. */
const MOST_STDIN = 65_536;
const MOST_ENV = 16;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/** A path below the run dir as its author wrote it: nothing in it is expanded, and it climbs nowhere. */
const insideRunDir = (path: unknown): boolean =>
  isStr(path) && path !== "" && !path.startsWith("/") && !/[~${}\0]/u.test(path) && !path.split("/").includes("..");

/** The rows for the fields of one `exec` step. Its keys are the closed set of `EXEC_KEYS`, which the caller has checked. */
export function execErrors(id: string, node: Readonly<Record<string, unknown>>, { env, judged }: Pick<NodeCtx, "env" | "judged">): GraphError[] {
  const out: GraphError[] = [];
  const bad = (field: string, msg: string): void => { out.push({ node: nodeId(id), field, msg }); };
  const given = (field: string): unknown => declaredNonNull(node, field);

  const argv = given("argv");
  if (argv === undefined) bad("argv", "exec node needs a fixed argv list (raw execve, no shell)");
  else if (!isArr(argv) || argv.length === 0 || !argv.every((word) => isStr(word) && word !== "" && !word.includes("\0"))) {
    bad("argv", "argv must be a non-empty list of non-empty strings (fixed argv, no shell)");
  } else {
    const { findings, programs } = argvResidency(argv as readonly string[], env, false);
    for (const { index, entrypoint, status, detail } of findings) {
      bad("argv", `argv[${String(index)}] ${pyRepr(entrypoint)} is not resident (${status}: ${detail}); use a stable install root`);
    }
    for (const program of programs) judged({ gate: nodeId(id), ...program });
  }

  const timeout = given("timeout");
  if (timeout !== undefined && (!isNum(timeout) || timeout <= 0 || timeout > MOST_TIMEOUT_S)) bad("timeout", `exec timeout must be a number in (0, ${String(MOST_TIMEOUT_S)}]`);
  for (const field of ["cwd", "read_file"]) {
    const path = given(field);
    if (path !== undefined && !insideRunDir(path)) bad(field, `${field} must be a non-empty run-dir-relative path (no absolute path, ~, $, {} or .. segments)`);
  }
  const stdin = given("stdin");
  if (stdin !== undefined && (!isStr(stdin) || [...stdin].length > MOST_STDIN)) bad("stdin", `stdin must be a string of at most ${String(MOST_STDIN)} characters`);
  const parse = given("parse");
  if (parse !== undefined && !(EXEC_PARSES as readonly unknown[]).includes(parse)) bad("parse", `parse ${pyRepr(parse as string)} invalid; allowed: ${pyList(EXEC_PARSES)}`);
  const exits = given("expect_exit");
  if (exits !== undefined && (!isArr(exits) || exits.length === 0 || !exits.every((code) => isPyInt(code) && code >= 0 && code <= 255))) {
    bad("expect_exit", "expect_exit must be a non-empty list of exit codes (integers 0..255)");
  }
  const names = given("env");
  if (names !== undefined && (!isArr(names) || names.length === 0 || names.length > MOST_ENV || new Set(names).size !== names.length || !names.every((name) => isStr(name) && ENV_NAME.test(name)))) {
    bad("env", `env must be a list of 1..${String(MOST_ENV)} unique environment variable names (letters, digits, underscore; not starting with a digit)`);
  }
  return out;
}
