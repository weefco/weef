// Which processes on this machine are weef's: known by their arguments and not their numbers, from `/proc` or one call of `ps`.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { dirname, join } from "node:path";

/** One process as one look saw it; `Z` is over and not yet reaped, `X` one that is dying. */
export type Proc = {
  readonly pid: number;
  readonly parent: number;
  readonly group: number;
  readonly state: string;
  /** The time it started at: clock ticks from `/proc`, the five words of `lstart` from `ps`; never compared with each other. */
  readonly start: string;
  /** The command line as one text, its arguments apart by one blank. */
  readonly command: string;
  /** Its arguments, as far as the system tells them: exact from `/proc`, split at blanks from `ps`. */
  readonly args: readonly string[];
};

/** Not over and waiting to be reaped, nor about to be. */
const isLive = ({ state }: Proc): boolean => state !== "Z" && state !== "X";

type How = "proc" | "ps";

/** What the system puts behind the path of a file that has lost its name. */
const NAMELESS = " (deleted)";

/** The fields of `/proc/<pid>/stat` past the name, which stands in brackets and may have any sign in it: 0 state, 1 parent, 2
 * group, 19 start in clock ticks. */
const statOf = (pid: number): readonly string[] | undefined => {
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
  } catch {
    return undefined;
  }
};

const argsOf = (pid: number): readonly string[] => {
  try {
    const args = readFileSync(`/proc/${String(pid)}/cmdline`, "utf8").split("\0");
    while (args.at(-1) === "") args.pop();
    return args;
  } catch {
    // It is over, or it is somebody else's.
    return [];
  }
};

const fromProc = (): readonly Proc[] => {
  const seen: Proc[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/u.test(name)) continue;
    const pid = Number(name);
    const stat = statOf(pid);
    if (stat === undefined) continue;
    const args = argsOf(pid);
    seen.push({ pid, parent: Number(stat[1]), group: Number(stat[2]), state: (stat[0] ?? "").slice(0, 1), start: stat[19] ?? "", command: args.join(" "), args });
  }
  return seen;
};

/** One line of `ps -A -ww -o pid=,ppid=,pgid=,stat=,lstart=,command=` in the C locale: four fields, five words of `lstart` (its day
 * of the month may be padded with a blank), and the command. */
const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})(?:\s+(.*))?$/u;

/** Every process, or the one with that number. */
const fromPs = (pid?: number): readonly Proc[] => {
  const which = pid === undefined ? ["-A"] : ["-p", String(pid)];
  const done = spawnSync("ps", [...which, "-ww", "-o", "pid=,ppid=,pgid=,stat=,lstart=,command="], { encoding: "utf8", maxBuffer: 1 << 26, env: { ...process.env, LC_ALL: "C" } });
  // Asked for one process that is gone, `ps` prints nothing and exits with 1.
  if (pid !== undefined && done.error === undefined && done.stdout.trim() === "") return [];
  if (done.error !== undefined || done.status !== 0) throw done.error ?? new Error(`ps said: ${String(done.stderr).trim()}`);
  const seen: Proc[] = [];
  for (const line of done.stdout.split("\n")) {
    const found = PS_LINE.exec(line);
    if (found === null) continue;
    const [, pid = "0", parent = "0", group = "0", stat = "?", start = "", command = ""] = found;
    seen.push({ pid: Number(pid), parent: Number(parent), group: Number(group), state: stat.slice(0, 1), start: start.replace(/\s+/gu, " ").trim(), command, args: wordsOf(command) });
  }
  return seen;
};

const wordsOf = (command: string): readonly string[] => command.split(" ").filter((word) => word !== "");

/** Whether the machine fills the table from `/proc`; otherwise it asks `ps`. */
const howHere = (): How => existsSync("/proc/self/stat") ? "proc" : "ps";

const canLook = (): boolean => howHere() === "proc" || spawnSync("ps", ["-A", "-o", "pid="], { encoding: "utf8" }).status === 0;

/** What this machine cannot do, in one line, or nothing when it can run the host. */
export const unsupported = (): string | undefined => canLook() ? undefined : "weef runs on Linux and macOS only: this machine has neither /proc nor ps";

/** A look at the processes of this machine, filled in the one way it has. */
export const table = (how: How = howHere()): readonly Proc[] => how === "proc" ? fromProc() : fromPs();

/** A place stands in a command line when it is bounded by blanks, or by an end of the line. */
export function hasPlace(command: string, place: string): boolean {
  if (place === "") return false;
  for (let at = command.indexOf(place); at !== -1; at = command.indexOf(place, at + 1)) {
    if ((at === 0 || command[at - 1] === " ") && (at + place.length === command.length || command[at + place.length] === " ")) return true;
  }
  return false;
}

/** Whether a command line names a folder directly below `root`, between blanks or at an end. */
const under = (command: string, root: string): boolean => {
  if (root === "") return false;
  for (let at = command.indexOf(root); at !== -1; at = command.indexOf(root, at + 1)) {
    if (at > 0 && command[at - 1] !== " ") continue;
    if (command[at + root.length] !== "/") continue;
    const start = at + root.length + 1;
    const end = command.indexOf(" ", start);
    const name = command.slice(start, end < 0 ? undefined : end);
    // A folder directly below the root has no slash in its name: one deeper is not the round's folder.
    if (name !== "" && !name.includes("/")) return true;
  }
  return false;
};

/** One look at the table, answering several questions without looking again. */
type Look = {
  readonly how: How;
  readonly procs: readonly Proc[];
  readonly of: (pid: number) => Proc | undefined;
  /** The time the process started at; nothing for one that is over or about to be reaped. */
  readonly startOf: (pid: number) => string | undefined;
  readonly isAt: (pid: number, place: string) => boolean;
  /** The processes that have an argument that names a folder directly below `root`. */
  readonly allIn: (root: string) => readonly number[];
};

export function look(how: How = howHere()): Look {
  const procs = table(how);
  const byPid = new Map(procs.map((one) => [one.pid, one] as const));
  const of = (pid: number): Proc | undefined => byPid.get(pid);
  return {
    how, procs, of,
    startOf: (pid) => { const one = of(pid); return one === undefined || !isLive(one) ? undefined : one.start; },
    isAt: (pid, place) => {
      const one = of(pid);
      if (one === undefined || !isLive(one)) return false;
      return how === "proc" ? one.args.includes(place) : hasPlace(one.command, place);
    },
    allIn: (root) => procs.filter((one) => isLive(one) && (how === "proc" ? one.args.some((arg) => dirname(arg) === root) : under(one.command, root))).map((one) => one.pid),
  };
}

const startProc = (pid: number): string | undefined => {
  const stat = statOf(pid);
  return stat === undefined || stat[0] === "Z" || stat[0] === "X" ? undefined : stat[19];
};

const onePs = (pid: number): Proc | undefined => fromPs(pid).find(isLive);

/** The time the process was started at: one read of its `/proc` file, or one `ps` of that process. */
export const startOf = (pid: number, seen?: Look, how: How = howHere()): string | undefined =>
  seen !== undefined ? seen.startOf(pid) : how === "proc" ? startProc(pid) : onePs(pid)?.start;

/** For how long after `ps` has shown a process at its place its number alone stands for it. */
const SURE_MS = 1000;
const sureOf = new Map<string, number>();

/** Whether the process has `place` among its arguments, from `/proc`, or by a signal and one `ps` elsewhere. */
export const isAt = (pid: number, place: string, how: How = howHere()): boolean => {
  if (how === "proc") return argsOf(pid).includes(place);
  const key = `${String(pid)} ${place}`;
  const isThere = isGiven(pid);
  if (isThere && Date.now() - (sureOf.get(key) ?? 0) < SURE_MS) return true;
  const is = isThere && hasPlace(onePs(pid)?.command ?? "", place);
  if (is) sureOf.set(key, Date.now());
  else sureOf.delete(key);
  return is;
};

/** Whether any process has the number. */
const isGiven = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

const send = (target: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(target, signal);
  } catch {
    // It was over by then.
  }
};

/** Ends a program with all that it has started in its group. One that is over is no error. */
export function killGroup(pid: number): void {
  for (const one of [-pid, pid]) send(one, "SIGKILL");
}

/** Whether any process of the group `pid` still runs; a zombie holds no pipe, so the table tells it apart. */
export function groupLives(pid: number, seen: Look = look()): boolean {
  try {
    process.kill(-pid, 0);
  } catch {
    return false;
  }
  return seen.procs.some((one) => one.group === pid && isLive(one));
}

/** The process and all that descends from it, as far as each parent still lives. */
function treeOf(root: number, seen: Look): readonly number[] {
  const parents = seen.procs.map((one) => [one.pid, one.parent] as const);
  const tree = [root];
  for (const pid of tree) tree.push(...parents.flatMap(([child, parent]) => parent === pid ? [child] : []));
  return tree;
}

/** Ends an agent with every command it has at work: a harness may give each command a process group of its own, so the group of the
 * agent does not hold them; each process is stopped first so it cannot start another meanwhile. */
export function killTree(root: number): void {
  const stopped = new Set<number>();
  for (;;) {
    const found = treeOf(root, look()).filter((pid) => !stopped.has(pid));
    if (found.length === 0) break;
    for (const pid of found) {
      send(pid, "SIGSTOP");
      stopped.add(pid);
    }
  }
  for (const pid of stopped) killGroup(pid);
}

/** The files in `dir` whose name starts so: none in a folder that is gone, which it may be from one moment to the next. */
export const namesIn = (dir: string, start: string): readonly string[] => {
  try {
    return readdirSync(dir).filter((name) => name.startsWith(start));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw cause;
  }
};

/** The processes that hold a stream file of `dir` open, by `/proc/<pid>/fd` on Linux or by `lsof` on a Mac; this process is never one. With
 *  `isGone` also one that has lost its name. */
export function holdersOf(dir: string, stream: string, isGone: boolean, how: How = howHere()): readonly number[] {
  const found = new Set<number>();
  if (how === "proc") {
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/u.test(name)) continue;
      for (const nth of [0, 1, 2]) {
        try {
          const path = readlinkSync(`/proc/${name}/fd/${String(nth)}`);
          if (path.startsWith(join(dir, stream)) && (isGone || !path.endsWith(NAMELESS))) found.add(Number(name));
        } catch {
          // It ended while being read, or it has no such fd.
        }
      }
    }
  } else {
    const files = namesIn(dir, stream).map((name) => join(dir, name));
    if (files.length > 0) {
      const done = spawnSync("lsof", ["-t", "-nP", "-a", "-d", "0-2", "--", ...files], { encoding: "utf8", maxBuffer: 1 << 26 });
      for (const line of (done.stdout ?? "").split("\n")) if (/^\d+$/u.test(line.trim())) found.add(Number(line.trim()));
    }
    if (isGone) {
      const done = spawnSync("lsof", ["-nP", "-a", "-d", "0-2", "-Fpn", "+L1"], { encoding: "utf8", maxBuffer: 1 << 26 });
      let pid = 0;
      for (const line of (done.stdout ?? "").split("\n")) {
        if (line.startsWith("p")) pid = Number(line.slice(1));
        if (line.startsWith("n") && line.slice(1).replace(NAMELESS, "").startsWith(join(dir, stream)) && pid > 0) found.add(pid);
      }
    }
  }
  found.delete(process.pid);
  return [...found];
}
