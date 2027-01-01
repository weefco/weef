// A Hermes home of a test's own, and what the tests over whole runs share: every verb is a process, as it is for a session.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { StepView } from "@weefco/weef-core";
import { bareEnv } from "../../../packages/host/test/support/env.ts";
import type { Status } from "@weefco/weef/watch";
import { CLI, driversOf, life, logOf, scratch } from "./support.ts";

/** The words that the tool `weef` of a Hermes session has where the host has another. */
const NAMES: Readonly<Record<string, string>> = {
  run_id: "run", gate_id: "gate", node: "step", run_context: "values", run_context_template: "values_template",
  accept_invalidate: "accept", owner: "by", timeout: "timeout_s",
};

/** A verb of the host, said for a session of this home. */
const asking = (args: readonly string[], stdin: string, env: Readonly<Record<string, string>>): { readonly code: number | null; readonly out: Record<string, unknown>; readonly stderr: string } => {
  const done = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", input: stdin, env: { ...bareEnv(), ...env } });
  return { code: done.status, stderr: done.stderr, out: done.stdout.trim() === "" ? {} : JSON.parse(done.stdout) as Record<string, unknown> };
};

/** One call of the tool `weef` by a session, as the plugin of Hermes makes it: the host's `ask` in its words, and the news
 *  of the session's mark, when there is any. */
export function tool(args: object, session: string, env: Readonly<Record<string, string>>): Record<string, unknown> {
  const owner = `hermes:${String(env["HERMES_HOME"])}#${session}`;
  const asked = Object.fromEntries(Object.entries(args).map(([key, value]) => [NAMES[key] ?? key, value]));
  const done = asking(["ask", "--owner", owner], JSON.stringify(asked), env);
  const said = done.code === 0 || "status" in done.out || "rows" in done.out
    ? done.out
    : { error: (done.out["why"] as string | undefined) ?? (done.stderr.trim().replace(/^weef: /u, "") || "refused"), ...done.out };
  // A driver leaves a mark with what is new, so a session without news costs one look at a path.
  const marked = existsSync(join(String(env["WEEF_HOME"]), "mail", encodeURIComponent(owner)));
  const text = marked ? String(asking(["inbox", "--owner", owner], "", env).out["text"] ?? "") : "";
  return text === "" ? said : { reply: said, news: text };
}
export const agent = (id: string, more: object = {}): object => ({ id, type: "agent", goal: `do ${id}`, retry: { transient: 0, bounded: 0 }, ...more });

/** A Hermes home of its own, a graph in it, and the verbs over them. */
export function home(nodes: readonly object[], agents: Readonly<Record<string, unknown>>, root: object = {}) {
  const { dir, script, env, letGo } = scratch(agents);
  const runs = join(String(env["WEEF_HOME"]), "runs");
  const file = (name: string, value: unknown): string => {
    writeFileSync(join(dir, name), JSON.stringify(value));
    return join(dir, name);
  };
  const graph = file("graph.json", { name: "live", ...root, nodes });
  /** The name that weef has for a session of this home. */
  const named = (session: string): string => `hermes:${dir}#${session}`;
  /** A verb, with `no` for the words of a refusal. */
  const say = async (...args: readonly string[]) => {
    const { code, stdout, stderr } = await life([CLI, ...args], env);
    const out = (stdout === "" ? {} : JSON.parse(stdout)) as Record<string, unknown>;
    return { code, no: (out["refused"] as { readonly error?: string } | undefined)?.error ?? stderr.replace(/^weef: /u, "").trim(), out };
  };
  const start = async (...more: readonly string[]) => {
    const { out, code, no } = await say("run", graph, ...more);
    assert.equal(code, 0, no);
    return String(out["run"]);
  };
  const status = async (run: string, verb = "status"): Promise<Status> => {
    const { out, no } = await say(verb, run, "--detail");
    assert.ok("view" in out, no);
    return out as unknown as Status;
  };
  const until = async (run: string, met: (steps: Readonly<Record<string, StepView>>, now: Status) => boolean): Promise<Status> => {
    for (let tries = 0; ; tries += 1) {
      const now = await status(run);
      if (met(stepsOf(now), now)) return now;
      assert.ok(tries < 100, JSON.stringify(now.view.steps));
      await sleep(50);
    }
  };
  /** The agents that were started, in that order, once there are so many. One that a run has begun has yet to say so. */
  const starts = async (count: number): Promise<readonly string[]> => {
    for (let tries = 0; logOf(script).length < count && tries < 100; tries += 1) await sleep(50);
    return logOf(script).map(({ key }) => key);
  };
  /** The prompts an agent was sent, in that order, by the key of its conversation. */
  const promptsOf = (run: string, key: string): readonly string[] => {
    const rounds = join(runs, run, "rounds");
    const all = existsSync(rounds) ? readdirSync(rounds).filter((name) => existsSync(join(rounds, name, "prompt.json"))) : [];
    return all.map((name) => ({ name, ...(JSON.parse(readFileSync(join(rounds, name, "prompt.json"), "utf8")) as { readonly key: string; readonly nth: number }) }))
      .filter((one) => one.key === key).sort((one, other) => one.nth - other.nth).map(({ name }) => readFileSync(join(rounds, name, "prompt.txt"), "utf8"));
  };
  return { dir, script, letGo, promptsOf, env, named, say, start, status, until, file, starts };
}
export const stepsOf = ({ view }: Status): Readonly<Record<string, StepView>> => Object.fromEntries(view.steps.map((step) => [step.id, step]));
export const verdict = ({ view }: Status): string | undefined => view.state === "over" ? view.verdict : undefined;
/** The process that drives a run. */
export const driverOf = (run: string): number => driversOf(run)[0] ?? Number.NaN;
