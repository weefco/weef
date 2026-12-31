import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { look, table } from "../../src/processes.ts";

const hasProc = (): boolean => existsSync("/proc/self/stat");

export const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

export const processes = (is: (args: readonly string[]) => boolean): readonly number[] => look().procs.filter((one) => one.state !== "Z" && one.state !== "X" && one.args.length > 0 && is(one.args)).map((one) => one.pid);

/** The processes whose command names the folder. */
export const procsIn = (dir: string): readonly number[] => table().filter(({ command }) => command.includes(dir)).map(({ pid }) => pid);

/** The environment that a process was started with, as far as the system tells it: exact from `/proc`, and from one `ps eww`
 *  elsewhere, where a value with blanks is the words after its key up to the next one. */
export function environOf(pid: number): Readonly<Record<string, string>> {
  if (hasProc()) {
    try {
      const raw = readFileSync(`/proc/${String(pid)}/environ`, "utf8");
      return Object.fromEntries(raw.split("\0").filter((line) => line !== "").map((line) => {
        const at = line.indexOf("=");
        return at < 0 ? [line, ""] as const : [line.slice(0, at), line.slice(at + 1)] as const;
      }));
    } catch {
      return {};
    }
  }
  const done = spawnSync("ps", ["eww", "-p", String(pid), "-o", "command="], { encoding: "utf8", maxBuffer: 1 << 26, env: { ...process.env, LC_ALL: "C" } });
  const found: Record<string, string> = {};
  let key: string | undefined;
  for (const word of (done.stdout ?? "").trim().split(" ")) {
    const start = /^([A-Za-z_][A-Za-z0-9_]*)=/u.exec(word);
    if (start === null) {
      if (key !== undefined) found[key] = `${found[key] ?? ""} ${word}`;
      continue;
    }
    key = start[1] ?? "";
    found[key] = word.slice(word.indexOf("=") + 1);
  }
  return found;
}

/** What a process holds in memory, in kilobytes: its peak on Linux, which `/proc` keeps, and its size now elsewhere, from `ps`.
 *  Nothing when it is gone or the machine does not say. */
export function rssKb(pid: number): number | undefined {
  if (hasProc()) {
    try {
      const said = /^Vm(?:HWM|RSS):\s+(\d+) kB$/mu.exec(readFileSync(`/proc/${String(pid)}/status`, "utf8"))?.[1];
      return said === undefined ? undefined : Number(said);
    } catch {
      return undefined;
    }
  }
  const done = spawnSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" });
  const said = done.status === 0 ? done.stdout.trim() : "";
  return /^\d+$/u.test(said) ? Number(said) : undefined;
}
