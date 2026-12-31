// A weef home of a test's own with the stand-in for its harness, and the command over it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { look, startOf } from "../../src/processes.ts";
import { bareEnv } from "./env.ts";

export const CLI = join(import.meta.dirname, "../../src/cli.ts");
export const agent = (id: string, more: object = {}): Readonly<Record<string, unknown>> => ({ id, type: "agent", goal: `Do ${id}.`, retry: { transient: 0, bounded: 0 }, ...more });

/** What a verb prints is checked by the test that asks. */
export type Said = { readonly code: number | null; readonly stderr: string; readonly out: any };
type Call = { readonly key: string; readonly session: string; readonly resumed: boolean; readonly pid: number; readonly prompt: string; readonly run: string; readonly cwd: string; readonly hidden?: string };

export function box(seats: Readonly<Record<string, object>> = { "*": { says: { ok: true } } }, config: object = {}) {
  const home = mkdtempSync(join(tmpdir(), "weef-box-"));
  const file = (name: string, value: unknown): string => { writeFileSync(join(home, name), JSON.stringify(value)); return join(home, name); };
  file("config.json", { harnesses: { standin: { module: join(import.meta.dirname, "standin-adapter.ts") } }, seats: 0, ...config });
  const script = file("script.json", seats);
  const env: Record<string, string> = { ...bareEnv(), WEEF_HOME: home, WEEF_STANDIN: script, STANDIN_SESSION: "" };

  const spawnWeef = (more: Readonly<Record<string, string>>, limit: number | undefined, args: readonly string[]): Promise<Said> => new Promise((done, reject) => {
    const child = limit === undefined
      ? spawn(process.execPath, [CLI, ...args], { env: { ...env, ...more }, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 })
      : spawn("/bin/sh", ["-c", `ulimit -f ${String(process.platform === "darwin" ? limit / 2 : limit)}; exec "$0" "$@"`, process.execPath, CLI, ...args], { env: { ...env, ...more }, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    const text = { stdout: "", stderr: "" };
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { text.stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { text.stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => { done({ code, stderr: text.stderr, out: text.stdout === "" ? undefined : JSON.parse(text.stdout) }); });
  });
  const weefAs = (more: Readonly<Record<string, string>>, ...args: readonly string[]): Promise<Said> => spawnWeef(more, undefined, args);
  const weef = (...args: readonly string[]): Promise<Said> => weefAs({}, ...args);
  /** A verb in a process whose files may be at most `limit` 512-byte blocks, which holds for root too. The `sh` of macOS counts in
   *  blocks of 1024. */
  const weefUnder = (limit: number, ...args: readonly string[]): Promise<Said> => spawnWeef({}, limit, args);
  const ok = async (...args: readonly string[]): Promise<Said["out"]> => {
    const { code, stderr, out } = await weef(...args);
    assert.equal(code, 0, `${args.join(" ")}: ${stderr}${JSON.stringify(out)}`);
    return out;
  };
  const graph = (nodes: readonly object[], root: object = {}): string => file("graph.json", { name: "box", ...root, nodes });
  const start = async (nodes: readonly object[], ...args: readonly string[]): Promise<string> => String((await ok("run", graph(nodes), ...args)).run);
  /** Every time the stand-in was started, in that order. The log is there a moment before its first line is. */
  const calls = (): readonly Call[] => existsSync(`${script}.log`) ? readFileSync(`${script}.log`, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Call) : [];
  const runs = (): readonly string[] => existsSync(join(home, "runs")) ? readdirSync(join(home, "runs")) : [];
  return { home, env, file, weef, weefAs, weefUnder, ok, graph, start, calls, runs };
}

/** Opens a store to look at it; not `readOnly`, which on macOS cannot read a WAL database no process holds open. */
export function looking(file: string, options: { readonly timeout?: number } = { timeout: 10_000 }): DatabaseSync {
  const db = new DatabaseSync(file, options);
  db.exec("PRAGMA query_only = 1");
  return db;
}

/** Looks until it is so, and says what it saw last when it never is. */
export async function until<T>(look: () => T | Promise<T>, is: (seen: T) => boolean): Promise<T> {
  for (let tries = 0; ; tries += 1) {
    const seen = await look();
    if (is(seen)) return seen;
    assert.ok(tries < 200, `it never came to that: ${JSON.stringify(seen)}`);
    await sleep(50);
  }
}

/** Asks for the state of the process and not for its arguments, which are empty for a moment when a shell turns into its command. */
export const lives = (pid: number): boolean => startOf(pid) !== undefined;

type Message = { readonly id?: number | string; readonly method?: string; readonly params?: any; readonly result?: any; readonly error?: unknown };

/** A client that answers a question of the server with `answers`, or that cannot be asked when it has none. */
export async function client(t: TestContext, env: Readonly<Record<string, string>>, answers?: (message: string) => object) {
  const child = spawn(process.execPath, [CLI, "mcp"], { env, stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => { child.kill(); });
  const open = new Map<number | string, (message: Message) => void>();
  const send = (message: object): void => { child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); };
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line) as Message;
    if (message.method === "elicitation/create") send({ id: message.id, result: answers?.(message.params.message) ?? { action: "decline" } });
    else if (message.id !== undefined) open.get(message.id)?.(message);
  });
  let nth = 0;
  const ask = (method: string, params: object): Promise<Message> => new Promise((done) => {
    nth += 1;
    open.set(nth, done);
    send({ id: nth, method, params });
  });
  const hello = await ask("initialize", { protocolVersion: "2025-06-18", capabilities: answers === undefined ? {} : { elicitation: {} }, clientInfo: { name: "test", version: "0" } });
  send({ method: "notifications/initialized" });
  /** One call of the tool, by the session `s1` unless another is named. */
  const weef = async (args: object, session = "s1"): Promise<any> => {
    const { result, error } = await ask("tools/call", { name: "weef", arguments: args, _meta: { standinSession: session } });
    assert.ok(result !== undefined, JSON.stringify(error));
    return JSON.parse(result.content[0].text);
  };
  let ended: number | null | undefined;
  const exit = new Promise<void>((done) => { child.once("exit", (code) => { ended = code; done(); }); });
  return { hello, ask, weef, close: async (): Promise<number | null> => { if (ended === undefined) { child.stdin.end(); await exit; } return ended ?? null; } };
}

/** A graph of the shelf run with `values`, and its run id. */
export const from = async (at: ReturnType<typeof box>, name: string, values: object): Promise<string> =>
  String((await at.ok("run", "--from", `general/${name}`, "--values", JSON.stringify(values))).run);

export const driversOf = (run: string): readonly number[] => {
  const seen = look();
  return seen.procs.filter((one) => one.state !== "Z" && one.state !== "X" && one.args.includes("drive") && one.args.includes(run)).map((one) => one.pid);
};
