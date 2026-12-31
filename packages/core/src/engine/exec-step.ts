import type { ExecNode } from "../grammar/types.ts";
import { pyList, pyRepr } from "../json.ts";
import type { CommandEnd, ExecLaunch, Printed } from "./adapter.ts";
import type { Files } from "./harvest.ts";
import type { Ran, Settled } from "./state.ts";

const TIMEOUT_S = 60;
/** What a record keeps of each stream, in bytes. */
export const PRINTED_BYTES = 32_768;
/** The most that `parse: json` reads, in bytes: a stream is kept whole up to it, and beyond it the step fails. */
export const PARSE_BYTES = 1_048_576;
const TAIL_CHARS = 2048;

export function execInputOf(node: ExecNode, runDir: string): ExecLaunch {
  const below = (path: string): string => node.cwd === undefined ? path : `${node.cwd}/${path}`;
  return {
    id: node.id, argv: node.argv, cwd: node.cwd === undefined ? runDir : `${runDir}/${node.cwd}`,
    timeoutS: node.timeout ?? TIMEOUT_S, stdin: node.stdin ?? "", env: node.env ?? [],
    expectExit: node.expect_exit ?? [0], parse: node.parse ?? "text",
    // The command finds it from where it runs, and so does its author.
    readFile: node.read_file === undefined ? undefined : below(node.read_file),
  };
}

const tailOf = (text: string): string => [...text].slice(-TAIL_CHARS).join("");
const cutBy = (bytes: number): string => `\n…[truncated ${String(bytes)} bytes]…`;
const textOf = ({ bytes, head, tail }: Printed): string => tail === undefined ? head : `${head}${cutBy(bytes - Buffer.byteLength(head) - Buffer.byteLength(tail))}\n${tail}`;
/** The length of the longest UTF-8 prefix of `bytes` that is at most `at` bytes: a cut never splits a character. */
const prefixEnd = (bytes: Buffer, at: number): number => {
  let end = Math.min(at, bytes.length);
  while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return end;
};

/** Both ends of a stream, as much of them as a record keeps. A step that reads its output as JSON was given more. */
function shortened({ bytes, head, tail }: Printed): Printed {
  if (bytes <= PRINTED_BYTES) return { bytes, head };
  const [front, back] = [Buffer.from(head), Buffer.from(tail ?? head)];
  let from = Math.max(0, back.length - PRINTED_BYTES / 2);
  while (from < back.length && (back[from]! & 0xc0) === 0x80) from += 1;
  return { bytes, head: front.subarray(0, prefixEnd(front, PRINTED_BYTES / 2)).toString("utf8"), tail: back.subarray(from).toString("utf8") };
}

/** The verdict on a command from what its harness says and the file it was to write; one that ran leaves what it printed in its record. */
export function execSettled({ argv: [program = ""], timeoutS, expectExit, parse, readFile }: ExecLaunch, end: CommandEnd | undefined, { read }: Pick<Files, "read">): Settled {
  if (end === undefined) return { status: "failed", errorClass: "spawn", error: "the harness does not say what became of the command" };
  if (end.kind !== "ran") {
    return end.kind === "refused" ? { status: "failed", errorClass: "precondition", error: end.why }
      : { status: "failed", errorClass: "spawn", error: `exec spawn failed for ${pyRepr(program)}: ${end.why}` };
  }

  const kept = { stdout: shortened(end.stdout), stderr: shortened(end.stderr) };
  const [stdout, stderr] = [textOf(kept.stdout), textOf(kept.stderr)];
  const ran: Ran = {
    exit_code: end.exit, duration_ms: end.durationMs, stdout_bytes: end.stdout.bytes, stderr_bytes: end.stderr.bytes,
    truncated: kept.stdout.tail !== undefined || kept.stderr.tail !== undefined, stdout, stderr,
    stdout_tail: tailOf(stdout), stderr_tail: tailOf(stderr),
  };
  const failed = (errorClass: "timeout" | "precondition" | "inputs" | "schema", error: string, seen = ran): Settled => ({ status: "failed", errorClass, error, ran: seen });
  if (end.timedOut) return failed("timeout", `exec timed out after ${String(timeoutS)}s: ${pyRepr(program)}`);
  if (!expectExit.includes(end.exit)) return failed("precondition", `exec exit_code ${String(end.exit)} not in expect_exit ${pyList(expectExit)}: ${pyRepr(program)}`);

  const file = readFile === undefined ? undefined : read(readFile);
  if (readFile !== undefined && file === undefined) return failed("inputs", `read_file ${pyRepr(readFile)} is missing (no file in the run directory)`);
  if (parse === "json") {
    const overParse = (what: string, bytes: number): Settled => failed("schema", `parse:json failed: ${what} is ${String(bytes)} bytes, more than the ${String(PARSE_BYTES)} bytes parse:json reads`);
    if (file === undefined && end.stdout.tail !== undefined) return overParse("what the command printed", end.stdout.bytes);
    if (file !== undefined && file.byteLength > PARSE_BYTES) return overParse(`read_file ${pyRepr(readFile ?? "")}`, file.byteLength);
  }
  const at = file === undefined ? 0 : prefixEnd(file, PARSE_BYTES);
  const over = file === undefined ? 0 : file.byteLength - at;
  const text = file === undefined ? (parse === "json" ? end.stdout.head : stdout) : `${file.subarray(0, at).toString("utf8")}${over === 0 ? "" : cutBy(over)}`;
  const seen = over === 0 ? ran : { ...ran, truncated: true };
  if (parse === "text") return { status: "done", output: text, ran: seen };
  try {
    return { status: "done", output: JSON.parse(text), ran: seen };
  } catch (cause) {
    return failed("schema", `parse:json failed: ${(cause as Error).message}`, seen);
  }
}
