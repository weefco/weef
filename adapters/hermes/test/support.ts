// What the tests share: a directory with a script for the stand-in `hermes`, and the processes over it.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { driversOf, lives } from "../../../packages/host/test/support/box.ts";
import { bareEnv } from "../../../packages/host/test/support/env.ts";

type Env = Readonly<Record<string, string>>;

/** The command of the weef host, which every verb of a test is a process of. */
export const CLI = join(import.meta.dirname, "../../../packages/host/src/cli.ts");

export function scratch(agents: Readonly<Record<string, unknown>>): { readonly dir: string; readonly script: string; readonly env: Env; readonly letGo: (name: string) => void } {
  const dir = mkdtempSync(join(tmpdir(), "weef-hermes-"));
  const script = join(dir, "script.json");
  writeFileSync(script, JSON.stringify({ agents }));
  // Homes of its own, so that no test takes a seat of this machine's runs, and none waits for another's start.
  const weef = join(dir, "weef");
  mkdirSync(weef);
  writeFileSync(join(weef, "config.json"), JSON.stringify({ harnesses: { hermes: { module: join(import.meta.dirname, "../src/index.ts") } }, paceS: 0 }));
  const hermes = join(dir, "hermes");
  writeFileSync(hermes, `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dirname, "standin", "hermes.mjs")}' "$@"\n`, { mode: 0o755 });
  return {
    dir, script, letGo: (name) => { writeFileSync(join(dir, name), ""); },
    env: { ...bareEnv(), HERMES_HOME: dir, WEEF_HOME: weef, WEEF_STANDIN: script, WEEF_HERMES_BIN: hermes },
  };
}

type Life = { readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly stdout: string; readonly stderr: string };

/** Runs one process of ours to its end. */
export function life(args: readonly string[], env: Env): Promise<Life> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env: { ...bareEnv(), ...env }, stdio: ["pipe", "pipe", "pipe"], timeout: 120_000 });
    // One that ends without reading it is fine.
    child.stdin.on("error", () => {}).end();
    const out = { stdout: "", stderr: "" };
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { out.stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { out.stderr += chunk; });
    child.once("error", reject);
    child.once("exit", (code, signal) => setImmediate(() => { resolve({ code, signal, ...out }); }));
  });
}

/** An agent that works until a test lets it go by this name: a test that looks while one works may take its time. */
export const waits = (name: string, more: object = { answer: { ok: true } }): object => ({ waits_for: name, ...more });

export { driversOf, lives };

type Call = { readonly id: string; readonly key: string; readonly session: string; readonly resumed: boolean; readonly pid: number; readonly profile?: string };

/** Every time the stand-in was started, in that order. */
export function logOf(script: string): readonly Call[] {
  const log = `${script}.log`;
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Call) : [];
}

/** The arguments every call of the stand-in `hermes` was given, in that order. */
export function asked(script: string): readonly (readonly string[])[] {
  const log = `${script}.argv`;
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter((line) => line !== "").map((line) => (JSON.parse(line) as { readonly argv: readonly string[] }).argv) : [];
}
