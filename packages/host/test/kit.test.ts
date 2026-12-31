import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { GUARANTEES, type AdapterUnderTest, type KitReport, type Snapshot } from "@weefco/weef-core/adapter-kit";
import { bareEnv } from "./support/env.ts";
import type { Plan } from "./support/life.ts";

const HOST: AdapterUnderTest = {
  drive: async ({ graph, seats, answers, death }) => {
    const home = mkdtempSync(join(tmpdir(), "weef-host-"));
    const file = (name: string, value: unknown): string => { writeFileSync(join(home, name), JSON.stringify(value)); return join(home, name); };
    file("config.json", { harnesses: { standin: { module: join(import.meta.dirname, "support/standin-adapter.ts") } }, seats: 0 });
    const env = { ...bareEnv(), WEEF_HOME: home, WEEF_STANDIN: file("script.json", seats) };
    const lives: Snapshot[][] = [];
    const live = async (dying: Plan["death"]): Promise<string> => {
      const plan = file("plan.json", { graph, ...(answers === undefined ? {} : { answers }), ...(dying === undefined ? {} : { death: dying }) } satisfies Plan);
      const journal = join(home, `life-${String(lives.length)}.jsonl`);
      writeFileSync(journal, "");
      const child = spawn(process.execPath, [join(import.meta.dirname, "support/life.ts"), plan, journal], { env, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
      const out = { stdout: "", stderr: "" };
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { out.stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { out.stderr += chunk; });
      const [code, signal] = await new Promise<[number | null, string | null]>((done) => child.once("close", (...how) => { done(how); }));
      if (dying === undefined) assert.equal(code, 0, `the driver failed: ${out.stderr}`);
      else assert.equal(signal, "SIGKILL", `the driver did not die: ${out.stderr}`);
      lives.push(readFileSync(journal, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Snapshot));
      return out.stdout;
    };
    let last = await live(death);
    if (death !== undefined) {
      await sleep(death.downMs ?? 0);
      last = await live(undefined);
    }
    const nodes = join(home, "runs/kit/run/nodes");
    const recordFiles = Object.fromEntries((existsSync(nodes) ? readdirSync(nodes) : []).map((name) => [`nodes/${name}`, readFileSync(join(nodes, name), "utf8")]));
    return { lives, recordFiles, ...JSON.parse(last) as Pick<KitReport, "outcome" | "endedAtMs"> };
  },
};

for (const { law, holds } of GUARANTEES) test(`host: ${law}`, () => holds(HOST));
