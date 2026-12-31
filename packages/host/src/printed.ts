// What programs have printed into files, read on from where the last look ended so that what nobody reads is not kept.
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import type { Adapter } from "./adapter.ts";

const CHUNK = 1 << 20;
const NEWLINE = 0x0a;

/** Answers with the text of a file as it is now, without the lines that are skipped; nothing may change in a file but its end. */
export function printedSoFar(skips: NonNullable<Adapter["skips"]> = () => false): (path: string) => string {
  const seen = new Map<string, { at: number; text: string }>();
  // The empty text behind the last newline has to stay, or two lines become one.
  const kept = (text: string): string => text.split("\n").filter((line) => line === "" || !skips(line)).join("\n");
  return (path) => {
    if (!existsSync(path)) return "";
    const last = seen.get(path) ?? { at: 0, text: "" };
    seen.set(path, last);
    const file = openSync(path, "r");
    try {
      const chunk = Buffer.allocUnsafe(CHUNK);
      // The line that is not whole yet, read again next look.
      let half = Buffer.alloc(0);
      for (;;) {
        const size = readSync(file, chunk, 0, CHUNK, last.at + half.length);
        if (size === 0) break;
        const bytes = Buffer.concat([half, chunk.subarray(0, size)]);
        const end = bytes.lastIndexOf(NEWLINE) + 1;
        last.text += kept(bytes.toString("utf8", 0, end));
        last.at += end;
        half = bytes.subarray(end);
      }
      return last.text + kept(half.toString("utf8"));
    } finally {
      closeSync(file);
    }
  };
}
