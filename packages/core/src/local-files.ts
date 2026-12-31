// Every refusal to read answers what a missing file answers.
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { HARVEST_SCAN_MAX_BYTES } from "./engine/answer.ts";
import type { Files } from "./engine/harvest.ts";
import type { Want } from "./run.ts";

export type RunDir = Files & {
  /** Makes the run dir, which a gate's check runs in, and the work dir of every round, and writes the record
   *  files, each whole or not at all. */
  readonly fill: (wanted: Pick<Want, "files" | "prompts">) => void;
};

/** The file a child that wrote its answer and died on the way back left it in. */
export const ANSWER_FILE = "answer.json";

function orNothing<T>(read: () => T | undefined): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

export function localFiles(runDir: string): RunDir {
  return {
    fill: ({ files, prompts }) => {
      mkdirSync(runDir, { recursive: true });
      for (const { path, text } of files) {
        const target = join(runDir, path);
        // Most files stand as they are from wake to wake. An agent works beside them, so the file itself is asked, and no link is followed.
        if (orNothing(() => lstatSync(target).isFile() && readFileSync(target, "utf8") === text) === true) continue;
        mkdirSync(dirname(target), { recursive: true });
        const partial = `${target}.${String(process.pid)}.tmp`;
        writeFileSync(partial, text);
        renameSync(partial, target);
      }
      for (const { launch } of prompts) mkdirSync(launch.workDir, { recursive: true });
    },
    // Containment is decided on the REAL path and the read is bounded: a link out of the run dir could
    // record a row for `/etc/hostname`, and one to `/dev/zero` could read until the driver dies.
    read: (path) => orNothing(() => {
      const root = realpathSync(runDir);
      const target = realpathSync(resolve(root, path));
      if (target !== root && !target.startsWith(root + sep)) return undefined;
      const fd = openSync(target, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) return undefined;
        const bytes = Buffer.allocUnsafe(stat.size);
        let read = 0;
        while (read < stat.size) {
          const n = readSync(fd, bytes, read, stat.size - read, read);
          if (n <= 0) break;
          read += n;
        }
        return bytes.subarray(0, read);
      } finally {
        closeSync(fd);
      }
    }),
    // An entry that is gone by the time it is looked at is not a file the child left behind.
    count: (workDir) => (orNothing(() => readdirSync(workDir, { recursive: true, encoding: "utf8" })) ?? [])
      .filter((name) => orNothing(() => statSync(join(workDir, name)))?.isFile() === true).length,
    answer: (workDir) => orNothing(() => {
      const path = join(workDir, ANSWER_FILE);
      const stat = lstatSync(path);
      return stat.isFile() && stat.size <= HARVEST_SCAN_MAX_BYTES ? { text: readFileSync(path, "utf8"), mtimeMs: stat.mtimeMs } : undefined;
    }),
  };
}
