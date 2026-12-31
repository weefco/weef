// The parity oracle's own probe for a driver with no event loop: `simulate.ts` runs a whole run synchronously, so the gate's
// `until_argv` check runs here, not in the engine. Weaker by construction: `spawnSync` cannot start a group, so the timeout kills
// only the direct child, and a probe that forked a helper and exited leaves that helper holding our pipes.
import { spawnSync } from "node:child_process";
import type { ProbeResult } from "../../src/engine/adapter.ts";
import { checkPath } from "../../src/launcher-env.ts";

/** The reference keeps the LAST 400 chars of each stream (`_aux_run`'s capture tails). */
const TAIL = 400;

/** What a probe whose argv names no program reports — the same answer the engine's face gives. */
const EMPTY_ARGV: ProbeResult = { lastExit: null, stdoutTail: "", stderrTail: "check: empty argv" };

type ProbeOptions = {
  /** The program to start. Without one, `argv[0]` is looked up. */
  readonly file?: string | undefined;
  readonly cwd: string;
  readonly timeoutS: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutNote: string;
};

/** Run one probe attempt synchronously: a program that outlived the bound reports `lastExit: null` with `timeoutNote` as stderr
 * tail, an unstartable one the same with the spawn error. */
export function runProbeSync(
  argv: readonly string[],
  options: ProbeOptions,
): ProbeResult {
  const [command, ...args] = argv;
  if (command === undefined) return EMPTY_ARGV;
  // `spawnSync` reads `timeout: 0` as no timeout at all, so a bound that rounds to nothing must still be 1 ms.
  const timeoutMs = Math.max(1, Math.round(options.timeoutS * 1000));
  const done = spawnSync(options.file ?? command, args, {
    argv0: command,
    cwd: options.cwd,
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    encoding: "utf8",
    env: { ...process.env, PATH: checkPath(process.env["PATH"]), ...options.env },
  });
  const stdout = (done.stdout ?? "").slice(-TAIL);
  const stderr = (done.stderr ?? "").slice(-TAIL);
  if (done.error !== undefined) {
    return (done.error as NodeJS.ErrnoException).code === "ETIMEDOUT"
      ? { lastExit: null, stdoutTail: stdout, stderrTail: options.timeoutNote }
      : { lastExit: null, stdoutTail: "", stderrTail: `${done.error.name}: ${done.error.message}` };
  }
  return { lastExit: done.status, stdoutTail: stdout, stderrTail: stderr };
}
