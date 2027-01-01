// The talker as a harness that keeps the background commands of its sessions, a line for each in `background.jsonl`, and ends them
// for one session after the other: LEFT_MS says how long each takes it, and it stops after nine seconds. Each call is a line in `ends.jsonl`.
// The file `left-says` makes it refuse (`no`), answer for no session (`nothing`) or never (`hang`).
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Adapter } from "../../src/adapter.ts";
import { killGroup } from "../../src/processes.ts";
import talker from "./talker-adapter.ts";

export type Row = { readonly run: string; readonly key: string; readonly session: string; readonly pid: number; readonly sinceMs: number };
export const rowsIn = (home: string): readonly Row[] => existsSync(join(home, "background.jsonl"))
  ? readFileSync(join(home, "background.jsonl"), "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Row) : [];

export default {
  ...talker,
  talk: {
    ...talker.talk,
    endLeft: async (sessions) => {
      const home = sessions[0]?.home ?? "";
      const end = Date.now() + 9000;
      appendFileSync(join(home, "ends.jsonl"), `${JSON.stringify(sessions.map(({ id }) => id))}\n`);
      const says = existsSync(join(home, "left-says")) ? readFileSync(join(home, "left-says"), "utf8") : "";
      if (says === "hang") await new Promise<never>(() => {});
      if (says === "nothing") return [];
      const answers: { readonly session: string; readonly why?: string }[] = [];
      for (const { id, beforeMs } of sessions) {
        // What comes up after this list is not in it.
        const rows = rowsIn(home).filter(({ session, sinceMs }) => session === id && sinceMs <= beforeMs);
        await sleep(Math.min(Number(process.env["LEFT_MS"] ?? 0), Math.max(0, end - Date.now())));
        const why = says === "no" ? "the harness refused to end it" : Date.now() >= end ? "the harness did not get to it" : undefined;
        if (why === undefined) for (const { pid } of rows) killGroup(pid);
        answers.push({ session: id, ...(why === undefined ? {} : { why }) });
      }
      return answers;
    },
  },
} satisfies Adapter;
