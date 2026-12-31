// The programs that a graph names itself: an `exec` step's command and a gate's check, with no shell, each writing to three stream
// files named by its id.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, fstatSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { constants } from "node:os";
import { join, sep } from "node:path";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import { checkPath, type CommandEnd, type Printed, type Probe, type ProbeResult } from "@weefco/weef-core";
import { unset, variablesOf } from "./approval.ts";
import { makeDir } from "./places.ts";
import { groupLives, holdersOf, killGroup, look, namesIn, startOf } from "./processes.ts";

/** How long after the kill the program has to be gone, so that an interrupt ends with no part of the group left. */
const KILL_GRACE_MS = 2000;

const STREAM = "command.";
const PID = ".pid";
const streamsOf = (dir: string, id: string): readonly string[] => ["in", "out", "err"].map((name) => join(realpathSync(dir), `${STREAM}${encodeURIComponent(id)}.${name}`));

/** Ends every command and check of a run that is at work, `dir` by its real path. Of a run that somebody removed also what they left in the
 *  background; its folder may be there still, with some of its files. */
export function endLeft(dir: string, isRemoved = false, how?: "proc" | "ps"): Effect.Effect<void> {
  return Effect.gen(function* () {
    // The processes the commands wrote down, by pid and start time, since a pid alone may stand for another process later.
    const written = namesIn(dir, STREAM).filter((name) => name.endsWith(PID)).flatMap((name) => {
      let said = "";
      try {
        said = readFileSync(join(dir, name), "utf8");
      } catch {
        // It went with the streams.
      }
      const said_ = said.trim();
      const at = said_.indexOf(" ");
      const [pid, born] = at < 0 ? [said_, ""] : [said_.slice(0, at), said_.slice(at + 1)];
      return /^\d+$/u.test(pid) && born !== "" ? [[pid, born] as const] : [];
    });
    for (;;) {
      const seen = look(how);
      const left = [
        ...holdersOf(dir, STREAM, isRemoved, how),
        ...written.filter(([pid, born]) => startOf(Number(pid), seen) === born).map(([pid]) => pid),
      ];
      if (left.length === 0) break;
      for (const pid of left) killGroup(Number(pid));
      yield* Effect.sleep("20 millis");
    }
    for (const name of namesIn(dir, STREAM)) rmSync(join(dir, name), { force: true });
  });
}

/** The folder itself, when it is one in the run dir: a link may lead out of there. */
function placeIn(runDir: string, cwd: string): string | undefined {
  makeDir(runDir);
  const root = realpathSync(runDir);
  try {
    const place = realpathSync(cwd);
    return `${place}${sep}`.startsWith(`${root}${sep}`) && statSync(place).isDirectory() ? place : undefined;
  } catch {
    return undefined;
  }
}

function printedIn(file: number, keep: number): Printed {
  const { size } = fstatSync(file);
  const part = (from: number, length: number): Buffer => {
    const bytes = Buffer.alloc(length);
    return bytes.subarray(0, readSync(file, bytes, 0, length, from));
  };
  // Both cuts land on a character boundary: a character cut in two decodes as U+FFFD.
  const headEnd = (bytes: Buffer): number => {
    if (bytes.length === 0) return 0;
    let start = bytes.length - 1;
    while (start > 0 && bytes.length - start < 4 && (bytes[start]! & 0xc0) === 0x80) start -= 1;
    const lead = bytes[start]!;
    const need = lead < 0x80 ? 1 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    return need === bytes.length - start ? bytes.length : start;
  };
  const tailStart = (bytes: Buffer): number => {
    let start = 0;
    while (start < bytes.length && start < 3 && (bytes[start]! & 0xc0) === 0x80) start += 1;
    return start;
  };
  if (size <= keep) return { bytes: size, head: part(0, size).toString("utf8") };
  const half = Math.floor(keep / 2);
  const [head, tail] = [part(0, half), part(size - half, half)];
  return { bytes: size, head: head.subarray(0, headEnd(head)).toString("utf8"), tail: tail.subarray(tailStart(tail)).toString("utf8") };
}

/** The run a command is of: its folder, its run dir, the steps that allowed it, and the variables that say which run it is. */
type Whose = { readonly dir: string; readonly runDir: string; readonly isAllowed: (step: string) => boolean; readonly vars: Readonly<Record<string, string>> };

/** Runs the command of a step until it is over or its time is up; an interrupt kills the program's group and waits until it is gone. */
export function runCommand({ dir, runDir, isAllowed, vars }: Whose, probe: Probe & Required<Pick<Probe, "command">>): Effect.Effect<CommandEnd> {
  return Effect.suspend(() => {
    const { gate, argv, cwd, command } = probe;
    const refused = (why: string): Effect.Effect<CommandEnd> => Effect.succeed({ kind: "refused", why: `${why}. Nothing was run` });
    if (!isAllowed(gate)) {
      return refused(`nobody has allowed this command of the run: ${JSON.stringify(argv).slice(0, 400)}. Amend the run with the graph it has, from a session in which a person can answer, and retry the step`);
    }
    const missing = unset(command.env);
    if (missing.length > 0) return refused(`the command is to get ${missing.join(", ")}, which is not set where the run is driven`);
    const place = placeIn(runDir, cwd);
    if (place === undefined) return refused(`its cwd '${cwd.slice(runDir.length + 1)}' is no folder in the run dir`);
    const here: NodeJS.ProcessEnv = { ...process.env, PATH: checkPath(process.env["PATH"]) };
    return ran(dir, { ...probe, cwd: place }, { ...Object.fromEntries(variablesOf(command.env).map((name) => [name, here[name]])), ...vars }, command);
  });
}

/** What a record keeps of each stream of a check is its end. */
const TAIL_CHARS = 400;

/** Runs the check of a gate once, with every variable there is. */
export function runCheck(dir: string, probe: Omit<Probe, "command">): Effect.Effect<ProbeResult> {
  return Effect.suspend(() => {
    makeDir(probe.cwd);
    return Effect.map(ran(dir, probe, { ...process.env, PATH: checkPath(process.env["PATH"]) }, { stdin: "", keepBytes: 8 * TAIL_CHARS }), (end): ProbeResult => {
      if (end.kind !== "ran") return { lastExit: null, stdoutTail: "", stderrTail: end.why };
      const [stdoutTail, stderrTail] = [end.stdout, end.stderr].map(({ head, tail = head }) => [...tail].slice(-TAIL_CHARS).join("")) as [string, string];
      return end.timedOut ? { lastExit: null, stdoutTail, stderrTail: `check timed out after ${String(probe.timeoutS)}s`, cutOff: true } : { lastExit: end.exit < 0 ? null : end.exit, stdoutTail, stderrTail };
    });
  });
}

function ran(dir: string, { id, file, argv: [program = "", ...args], cwd, timeoutS }: Omit<Probe, "command">, env: NodeJS.ProcessEnv, { stdin, keepBytes }: Pick<Required<Probe>["command"], "stdin" | "keepBytes">): Effect.Effect<CommandEnd> {
  return Effect.gen(function* () {
    const names = streamsOf(dir, id);
    const pidFile = join(realpathSync(dir), `${STREAM}${encodeURIComponent(id)}${PID}`);
    const files = names.map((name) => openSync(name, "w+", 0o600)) as [number, number, number];
    const letGo = (): void => {
      for (const name of [...names, pidFile]) rmSync(name, { force: true });
      for (const stream of files) closeSync(stream);
    };
    // With a position, the write leaves the program to read from the start.
    writeSync(files[0], stdin, 0);
    const start = performance.now();
    const started = file ?? program;
    // Bun names `argv[0]` and not the file that was started, and the file is what the operator has to look at.
    const whyOf = (error: Error): string => error.message.includes(started) ? error.message : `spawn ${started}: ${error.message}`;
    let child: ChildProcess;
    try {
      child = spawn(started, args, { argv0: program, cwd, env, detached: true, stdio: files });
    } catch (cause) {
      letGo();
      return { kind: "unstartable", why: whyOf(cause as Error) };
    }
    // Beside its streams, a command that closes them is still found by the next driver.
    const born = child.pid === undefined ? undefined : startOf(child.pid);
    if (child.pid !== undefined && born !== undefined) writeFileSync(pidFile, `${String(child.pid)} ${born}`);
    const ended = Effect.gen(function* () {
      const { code, signal, error, isLate } = yield* followed(child, timeoutS);
      if (error !== undefined) return { kind: "unstartable", why: whyOf(error) } as CommandEnd;
      const signals: Readonly<Record<string, number>> = constants.signals;
      return {
        // A program that ended by itself before this process looked at the clock was in time.
        kind: "ran", exit: code ?? -(signals[signal ?? "SIGKILL"] ?? 9), timedOut: isLate && signal === "SIGKILL",
        durationMs: Math.round(performance.now() - start), stdout: printedIn(files[1], keepBytes), stderr: printedIn(files[2], keepBytes),
      } as CommandEnd;
    });
    return yield* ended.pipe(Effect.ensuring(Effect.sync(letGo)));
  });
}

type End = { readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly error?: Error; readonly isLate: boolean };

function followed(child: ChildProcess, timeoutS: number): Effect.Effect<End> {
  const { pid } = child;
  const ended = Deferred.makeUnsafe<End>();
  const done = (end: End): void => { Deferred.doneUnsafe(ended, Effect.succeed(end)); };
  child.once("error", (error) => { done({ code: null, signal: null, error, isLate: false }); });
  child.once("exit", (code, signal) => { done({ code, signal, isLate: false }); });
  return Deferred.await(ended).pipe(
    // An interrupt ends the group and does not return until no process of it is left.
    Effect.onInterrupt(() => Effect.gen(function* () {
      if (pid === undefined) return;
      killGroup(pid);
      yield* Effect.repeat(Effect.sync(() => groupLives(pid)), { until: (alive) => !alive, schedule: Schedule.spaced("10 millis") }).pipe(
        Effect.timeoutOption(KILL_GRACE_MS),
      );
    })),
    Effect.timeoutOrElse({
      duration: timeoutS * 1000,
      orElse: () => Deferred.await(ended).pipe(
        Effect.timeoutOption(KILL_GRACE_MS),
        Effect.map((closed): End => Option.isSome(closed) ? { ...closed.value, isLate: true } : { code: null, signal: "SIGKILL", isLate: true }),
      ),
    }),
  );
}
