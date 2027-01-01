// The keys of a step that Hermes serves, and the models it is asked for: what each does to a run, through the command, with
// git real and `bd` and `hermes` stand-ins.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { StepView } from "@weefco/weef-core";
import { environOf } from "../../../packages/host/test/support/procs.ts";
import type { Status } from "@weefco/weef/watch";
import hermes from "../src/index.ts";
import { agent } from "./home.ts";
import { asked, CLI, life, logOf, scratch } from "./support.ts";

const SAYS = { answer: { ok: true } };

function home(agents: Readonly<Record<string, unknown>>, config: object = {}) {
  const { dir, script, env } = scratch(agents);
  mkdirSync(join(dir, "bin"));
  writeFileSync(script, JSON.stringify({ agents, config }));
  let run = "";
  /** A verb, about the last run that was started unless it starts one. `no` has the words of a refusal. */
  const say = async (verb: string, args: readonly string[] = [], more: Readonly<Record<string, string>> = {}) => {
    const { code, stdout, stderr } = await life([CLI, verb, ...(verb === "run" ? [] : [run]), ...args], { ...env, PATH: `${join(dir, "bin")}:${process.env["PATH"] ?? ""}`, ...more });
    const out = (stdout === "" ? {} : JSON.parse(stdout)) as Record<string, unknown>;
    return { code, no: stderr + (out["refused"] === undefined ? "" : JSON.stringify(out["refused"])), out };
  };
  const start = async (nodes: readonly object[], more: Readonly<Record<string, string>> = {}) => {
    writeFileSync(join(dir, "graph.json"), JSON.stringify({ name: "keys", nodes }));
    const said = await say("run", [join(dir, "graph.json")], more);
    if (said.code === 0) run = String(said.out["run"]);
    return said;
  };
  const over = async (): Promise<Readonly<Record<string, StepView>>> => {
    const { out, no } = await say("wait", ["--detail"]);
    assert.ok("view" in out, no);
    return Object.fromEntries((out as unknown as Status).view.steps.map((step) => [step.id, step]));
  };
  /** A file that the host keeps of a round. */
  const kept = (round: string, name: string): string => join(String(env["WEEF_HOME"]), "runs", run, "rounds", encodeURIComponent(round), name);
  return { dir, script, say, start, over, kept };
}

/** A repository with one committed file, `a.txt`. */
function repository(path: string): (...args: readonly string[]) => string {
  mkdirSync(path, { recursive: true });
  const git = (...args: readonly string[]): string => execFileSync("git", ["-C", path, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
  git("init", "-q");
  writeFileSync(join(path, "a.txt"), "one\n");
  git("add", "a.txt");
  git("commit", "-qm", "one");
  return git;
}

test("a step that leaves its repository with uncommitted work has failed, until the work is committed and it is retried", async () => {
  const at = home({ fix: { ...SAYS, files: { "../../../../lane/a.txt": "two", "../../../../lane/scratch.txt": "new" } }, look: SAYS });
  const git = repository(join(at.dir, "lane"));
  const { code, no } = await at.start([agent("fix", { repo: join(at.dir, "lane") }), agent("look", { after: ["fix"] })]);
  assert.equal(code, 0, no);
  const { fix } = await at.over();
  assert.ok(fix?.state === "failed" && fix.errorClass === "incomplete_work", JSON.stringify(fix));
  assert.match(fix.error ?? "", /lane has 1 uncommitted change \(M a\.txt\)/u);
  assert.deepEqual(logOf(at.script).map(({ key }) => key), ["fix#0"], "a step ran on work that nobody can see");
  // Neither a retry nor an amendment sends an agent into what the first one left.
  writeFileSync(join(at.dir, "next.json"), JSON.stringify({ name: "keys", nodes: [agent("fix", { repo: join(at.dir, "lane"), goal: "do it well" }), agent("look", { after: ["fix"] })] }));
  for (const [verb, ...args] of [["retry"], ["amend", "--graph", join(at.dir, "next.json"), "--accept", "*"]] as const) {
    const no = await at.say(verb, args);
    assert.equal(no.code, 2, `${verb} was let through`);
    assert.match(no.no, /step 'fix': it is to work in a repository that is not clean/u);
  }
  git("commit", "-qam", "two");
  assert.equal((await at.say("retry")).code, 0);
  const after = await at.over();
  assert.deepEqual([after["fix"]?.state, after["look"]?.state], ["done", "done"]);
});

test("a run is refused whose step is to work in a repository that others left dirty", async () => {
  const at = home({ "*": SAYS });
  const git = repository(join(at.dir, "lane"));
  writeFileSync(join(at.dir, "lane", "a.txt"), "half\n");
  const no = await at.start([agent("fix", { repo: join(at.dir, "lane") })]);
  assert.equal(no.code, 2);
  assert.match(no.no, /step 'fix': it is to work in a repository that is not clean: .*M a\.txt/u);
  assert.equal(logOf(at.script).length, 0);
  git("checkout", "-q", "a.txt");
  assert.equal((await at.start([agent("fix", { repo: join(at.dir, "lane") })])).code, 0);
  assert.equal((await at.over())["fix"]?.state, "done");
});

test("a step runs as the profile it names, in every round, and only as one that takes work from this home", async () => {
  const at = home({ a: [{ reply: "no answer yet", sleep_after: 1 }, { answer: { n: 1 } }] });
  const consent = (name: string, from: readonly string[]): void => {
    mkdirSync(join(at.dir, "profiles", name), { recursive: true });
    writeFileSync(join(at.dir, "profiles", name, "config.yaml"), "");
    writeFileSync(join(at.dir, "profiles", name, "workflow_team.json"), JSON.stringify({ accept_from: from }));
  };
  consent("writer", ["default"]);
  consent("shy", ["somebody"]);
  const no = await at.start([agent("a", { profile: "shy" })]);
  assert.equal(no.code, 2);
  assert.match(no.no, /profile 'shy' cannot be used: this host has \['writer'\]/u);
  const step = agent("a", { profile: "writer", schema: { type: "object", required: ["n"] } });
  assert.equal((await at.start([step], { OPENAI_API_KEY: "of this home" })).code, 0);
  // The agent itself is asked, and not the shell around it: macOS shows the environment of none of its own programs.
  while (logOf(at.script).length === 0) await sleep(20);
  const env = environOf(logOf(at.script)[0]?.pid ?? 0);
  assert.equal(env["HERMES_HOME"], at.dir);
  assert.equal(env["OPENAI_API_KEY"], undefined, "it has the keys of the home that started it");
  assert.ok(["WEEF_RUN_DIR", "HERMES_WF_RUN_DIR"].every((name) => (env[name] ?? "").endsWith("/run")), "it does not find its run");
  assert.equal((await at.over())["a"]?.state, "done");
  assert.deepEqual(logOf(at.script).map(({ id, profile, resumed }) => [id, profile, resumed]), [["a#0/1", "writer", false], ["a#0/2", "writer", true]]);
});

test("a step that was to close its tracker item has failed when bd says that it is open, and is not asked when it claims nothing", async () => {
  const at = home({ shut: SAYS, left: SAYS, honest: { answer: { note: "close-pending: it is assigned to another" } } });
  mkdirSync(join(at.dir, "store"));
  // It is called as `bd -C <store> show <id> --json`.
  writeFileSync(join(at.dir, "bin", "bd"), `#!/bin/sh\necho "$4" >> "$2/asked"\ncat "$2/$4.json"\n`);
  chmodSync(join(at.dir, "bin", "bd"), 0o755);
  const bead = (id: string, status: string): object => {
    writeFileSync(join(at.dir, "store", `${id}.json`), JSON.stringify([{ id, status, assignee: "somebody" }]));
    return { bead_close: { store: join(at.dir, "store"), id } };
  };
  const { code, no } = await at.start([
    agent("shut", { ...bead("t-1", "closed") }), agent("left", { ...bead("t-2", "in_progress") }),
    agent("honest", { ...bead("t-3", "open") }),
  ]);
  assert.equal(code, 0, no);
  const { shut, left, honest } = await at.over();
  assert.deepEqual([shut?.state, left?.state, honest?.state], ["done", "failed", "done"]);
  const told = readFileSync(at.kept("honest#0/1", "prompt.txt"), "utf8");
  assert.match(told, new RegExp(`^When the work is done, close the bead t-3: \`bd -C ${join(at.dir, "store")} close t-3 .*close-pending: <why>`, "u"));
  assert.ok(left?.state === "failed" && left.errorClass === "bead_close");
  assert.equal(left.error, "bead_close_unproven: t-2: it is in_progress, assigned to somebody");
  assert.deepEqual(readFileSync(join(at.dir, "store", "asked"), "utf8").trim().split("\n").sort(), ["t-1", "t-2"]);
});

test("a model goes by the names Hermes has for it, and one that Hermes does not have refuses the run", async () => {
  const at = home({ "*": SAYS }, { model: { default: "opus", aliases: { opus: "anthropic/claude-opus-5-6", sol: "openai-codex/gpt-6-sol" } }, "providers.house.base_url": "http://House.test/v1/", "plugins.entries.hermes-workflows.settings.models": { quick: "sol" } });
  const lists = (ageH: number): void => {
    const saidS = Date.now() / 1000 - ageH * 3600;
    writeFileSync(join(at.dir, "provider_models_cache.json"), JSON.stringify({ "openai-codex": { at: saidS, models: ["gpt-6-sol", "gpt-6-mini"] }, "custom:http://house.test/v1#k1": { at: saidS, models: ["small"] } }));
  };
  lists(1);
  const unknown = await at.start([agent("a", { model: "solo" })]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.no, /unknown model 'solo'.*tiers: \['quick'\]; aliases: \['opus', 'sol'\]/u);
  const gone = await at.start([agent("a", { model: "gpt-5", provider: "openai-codex" })]);
  assert.equal(gone.code, 2);
  assert.match(gone.no, /step 'a': it asks openai-codex for 'gpt-5', and Hermes knows no such model there\. It has: gpt-6-mini, gpt-6-sol/u);
  // The list of a provider that the config names is filed under its address.
  const house = await at.start([agent("a", { model: "large", provider: "house" })]);
  assert.equal(house.code, 2);
  assert.match(house.no, /step 'a': it asks house for 'large', .* It has: small/u);
  assert.equal(logOf(at.script).length, 0);

  const { code, no } = await at.start([agent("a", { model: "sol" }), agent("b", { model: "quick" }), agent("c", { model: "gpt-5", provider: "openai-codex", require_route: false })]);
  assert.equal(code, 0, no);
  const steps = await at.over();
  assert.deepEqual(Object.values(steps).map(({ state }) => state), ["done", "done", "done"]);
  const flags = readdirSync(`${at.script}.sessions`).map((name) => (JSON.parse(readFileSync(join(`${at.script}.sessions`, name), "utf8")) as { readonly flags: Readonly<Record<string, string>> }).flags);
  assert.deepEqual(flags.map(({ provider, model }) => `${String(provider)}/${String(model)}`).sort(), ["openai-codex/gpt-5", "openai-codex/gpt-6-sol", "openai-codex/gpt-6-sol"]);
  // The graph of a run at work, or over, goes through the same door.
  writeFileSync(join(at.dir, "next.json"), JSON.stringify({ name: "keys", nodes: [agent("a", { model: "gpt-5", provider: "openai-codex" })] }));
  assert.equal((await at.say("amend", ["--graph", join(at.dir, "next.json")])).code, 2);
  lists(48);
  assert.equal((await at.say("diff", ["--graph", join(at.dir, "next.json")])).code, 0, "a list of two days ago refused a model");
});

test("an agent that answers once gets no tools, and a title goes to a Hermes that can show it", async () => {
  const at = home({ "*": SAYS });
  const flags = (): readonly (readonly [string | undefined, string | undefined, string | undefined])[] => logOf(at.script).map(({ session }) => {
    const { flags: had } = JSON.parse(readFileSync(join(`${at.script}.sessions`, session), "utf8")) as { readonly flags: Readonly<Record<string, string>> };
    return [had["toolsets"], had["max-turns"], had["display-title"]];
  });
  const nodes = [agent("once", { mode: "single_call", display_title: "Sum it up" }), agent("works", { after: ["once"], display_title: "Do it", max_turns: 9 })];
  assert.equal((await at.start(nodes)).code, 0);
  await at.over();
  assert.deepEqual(flags(), [[",", "2", undefined], [undefined, "9", undefined]]);
  const newer = home({ "*": SAYS });
  writeFileSync(newer.script, JSON.stringify({ agents: { "*": SAYS }, titles: true }));
  assert.equal((await newer.start(nodes)).code, 0);
  await newer.over();
  assert.deepEqual(readdirSync(`${newer.script}.sessions`).map((name) => (JSON.parse(readFileSync(join(`${newer.script}.sessions`, name), "utf8")) as { readonly flags: Readonly<Record<string, string>> }).flags["display-title"]).sort(), ["Do it", "Sum it up"]);
});

test("a step that may only read goes only where the plugin of that Hermes says that it fences, by any name, and is told so", async () => {
  const at = home({ "*": SAYS });
  mkdirSync(join(at.dir, "profiles", "writer"), { recursive: true });
  writeFileSync(join(at.dir, "profiles", "writer", "config.yaml"), "");
  writeFileSync(join(at.dir, "profiles", "writer", "workflow_team.json"), JSON.stringify({ accept_from: ["default"] }));
  const nodes = [agent("look", { read_only: true }), agent("there", { read_only: true, profile: "writer" }), agent("works", { read_only: false })];
  const off = (profile?: string): RegExp =>
    new RegExp(`step '${profile === undefined ? "look" : "there"}': it may only read, and no plugin of ${profile === undefined ? "this Hermes" : `the profile '${profile}'`} says that it keeps it to that`, "u");
  // None of these lets the run start: no plugin, whichever name its config wears, said that it fences.
  for (const [more, why] of [
    // The plugin is installed and switched off: it is not loaded, so its command is not there.
    [{ config: { plugins: { enabled: ["other"], entries: { weef: { enabled: false } } } } }, off()],
    // A 2.9 plugin of the new name is loaded: that version has no `weef-plugin` command.
    [{ config: { plugins: { enabled: ["hermes-workflows"] } } }, off()],
    // Both names in the config, and the plugin answers that it does not fence.
    [{ config: { plugins: { enabled: ["weef", "hermes-workflows"] } }, fences: false }, off()],
    // The plugin says that it fences, but its command fails after printing that.
    [{ config: { plugins: { enabled: ["weef"] } }, fences: true, commandExit: 1 }, off()],
    // This home has the plugin; the profile a step names has not.
    [{ config: { plugins: { enabled: ["weef"] } }, fences: { "": true } }, off("writer")],
    // A home whose config Hermes cannot read.
    [{ unreadable: true }, off()],
  ] as const) {
    writeFileSync(at.script, JSON.stringify({ agents: { "*": SAYS }, ...more }));
    const no = await at.start(nodes);
    assert.equal(no.code, 2, JSON.stringify(more));
    assert.match(no.no, why);
  }
  assert.equal(logOf(at.script).length, 0, "an agent was started without the fence");
  // The guard answers under the old name and under the new one: the name is not what the adapter reads.
  for (const [more, enabled] of [[{ fences: true }, ["weef"]], [{ fences: { "": true, writer: true } }, ["hermes-workflows"]]] as const) {
    writeFileSync(at.script, JSON.stringify({ agents: { "*": SAYS }, config: { plugins: { enabled } }, ...more }));
    const before = asked(at.script).length;
    const { code, no } = await at.start(nodes);
    assert.equal(code, 0, no);
    await at.over();
    const promptOf = (step: string): string => readFileSync(at.kept(`${step}#0/1`, "prompt.txt"), "utf8");
    const readOnly = "You may only read and search, with tools such as read_file, search_files and web_search. Every other tool is refused to you, the terminal too, also for a command that only reads. Report what you find.";
    assert.equal(promptOf("look").split("\n\n")[0], readOnly);
    assert.equal(promptOf("there").split("\n\n")[0], readOnly);
    assert.ok(!promptOf("works").includes(readOnly), "a step that may write was told that it may only read");
    assert.deepEqual(asked(at.script).slice(before).filter((argv) => argv.includes("weef-plugin")), [["weef-plugin"], ["-p", "writer", "weef-plugin"]], "the fence is asked of the Hermes of each profile, and the config is not read for a name");
    assert.deepEqual(asked(at.script).slice(before).filter((argv) => argv.includes("config")), [], "the config was read for a plugin name");
  }
});

test("what Hermes says of a model and a provider is asked once, and not again for each graph", () => {
  const agents = { "*": SAYS };
  const { dir, script, env } = scratch(agents);
  const config = { model: { default: "sol", aliases: { sol: "openai-codex/gpt-6-sol" } }, providers: { house: { base_url: "http://house.test/v1" } } };
  writeFileSync(script, JSON.stringify({ agents, config, providers: ["house"] }));
  type Graph = Parameters<NonNullable<typeof hermes.judge>>[0];
  const graph = { name: "keys", nodes: [agent("a", { model: "sol", provider: "house" })] } as unknown as Graph;
  const before = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const judged = (): readonly { readonly step: string }[] => hermes.judge?.(graph, { home: dir, runDir: dir, starts: () => false, isQuiet: false }) ?? [];
  try {
    assert.equal(hermes.door(graph, dir).models.defaultModel, "sol");
    assert.equal(hermes.door(graph, dir).models.defaultModel, "sol");
    assert.deepEqual(judged(), []);
    assert.deepEqual(judged(), []);
    const calls = asked(script);
    assert.deepEqual(calls.filter((argv) => argv.includes("config")), [["config", "get", "model", "--json"]], "the model table was asked more than once");
    assert.deepEqual(calls.filter((argv) => argv.includes("weef-plugin")), [["weef-plugin", "house"]], "the provider table was asked more than once");
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("the fence is asked of Hermes again for each graph, so a stale yes does not pass for a changed plugin", () => {
  const agents = { "*": SAYS };
  const { dir, script, env } = scratch(agents);
  const config = { plugins: { enabled: ["hermes-workflows"] } };
  writeFileSync(script, JSON.stringify({ agents, config, fences: true }));
  type Graph = Parameters<NonNullable<typeof hermes.judge>>[0];
  const graph = { name: "keys", nodes: [agent("look", { read_only: true })] } as unknown as Graph;
  const before = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const judged = (): readonly { readonly step: string }[] => hermes.judge?.(graph, { home: dir, runDir: dir, starts: () => false, isQuiet: false }) ?? [];
  try {
    assert.deepEqual(judged(), []);
    // The plugin is switched off after the first check: the second check asks again and refuses.
    writeFileSync(script, JSON.stringify({ agents, config: { plugins: { enabled: [] } } }));
    assert.equal(judged()[0]?.step, "look");
    // It answers once more, then the config becomes unreadable: the earlier yes must not stand.
    writeFileSync(script, JSON.stringify({ agents, config, fences: true }));
    assert.deepEqual(judged(), []);
    writeFileSync(script, JSON.stringify({ agents, unreadable: true }));
    assert.equal(judged()[0]?.step, "look");
    assert.deepEqual(asked(script).filter((argv) => argv.includes("weef-plugin")).length, 4, "each check asked Hermes once");
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
