// What becomes of a round of Hermes through the host: the session, what comes back, the deaths, and what is refused.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { deathClass } from "../../../packages/core/src/engine/children.ts";
import hermes from "../src/index.ts";
import { asked, CLI, life, logOf, scratch } from "./support.ts";

type Rec = { readonly status: string; readonly output?: unknown; readonly error_class?: string; readonly attempts?: number; readonly spend?: number; readonly error?: string };

/** A graph, and the command over it. */
function weef(nodes: readonly object[], agents: Readonly<Record<string, unknown>>, more: Readonly<Record<string, string>> = {}) {
  const { dir, script, env } = scratch(agents);
  const graph = join(dir, "graph.json");
  writeFileSync(graph, JSON.stringify({ name: "t", nodes }));
  const say = async (...args: readonly string[]) => {
    const { code, stdout, stderr } = await life([CLI, ...args], { ...env, ...more });
    return { code, stderr, out: (stdout === "" ? {} : JSON.parse(stdout)) as { readonly run?: string; readonly refused?: { readonly error: string; readonly commands?: readonly { readonly approve: string }[] } } };
  };
  /** Runs the graph to its end, with a yes to the checks of its gates, and has what the refusal said when it did not start. */
  const run = async (): Promise<{ readonly code: number | null; readonly no: string; readonly records: Readonly<Record<string, Rec>> }> => {
    const first = await say("run", graph);
    const asked = first.out.refused?.commands;
    const { code, out, stderr } = asked === undefined ? first : await say("run", graph, "--approve", asked.map(({ approve }) => approve).join(","));
    if (out.run === undefined) return { code, no: stderr + (out.refused?.error ?? ""), records: {} };
    await say("wait", out.run);
    const nodesDir = join(String(env["WEEF_HOME"]), "runs", out.run, "run", "nodes");
    return { code, no: "", records: Object.fromEntries(readdirSync(nodesDir).map((name) => [name.replace(/\.json$/u, ""), JSON.parse(readFileSync(join(nodesDir, name), "utf8")) as Rec])) };
  };
  return { dir, script, graph, run, say, sessions: () => readdirSync(`${script}.sessions`).map((name) => JSON.parse(readFileSync(join(`${script}.sessions`, name), "utf8")) as { readonly prompts: readonly string[] }) };
}

const providerCalls = (script: string): readonly (readonly string[])[] => asked(script).filter((argv) => argv.includes("weef-plugin"));

test("a correction goes on in the session of its agent, and the record counts the tokens of both rounds once", async () => {
  const at = weef([{ id: "a", type: "agent", goal: "answer", schema: { required: ["n"] } }],
    { a: [{ reply: "no idea", spend_tokens: 100 }, { answer: { n: 1 }, spend_tokens: 30 }] });
  const { records } = await at.run();
  assert.deepEqual([records["a"]?.status, records["a"]?.output, records["a"]?.attempts, records["a"]?.spend], ["done", { n: 1 }, 2, 130]);
  assert.deepEqual(logOf(at.script).map(({ resumed }) => resumed), [false, true]);
  assert.equal(at.sessions().length, 1);
  assert.equal(at.sessions()[0]?.prompts.length, 2);
});

test("a round that says nothing usable is judged by its own words and not by the ones of the round before", async () => {
  const at = weef([{ id: "a", type: "agent", goal: "answer", schema: { required: ["n"] } }], { a: [{ answer: { wrong: 1 } }, { reply: "I give up." }] });
  assert.deepEqual((await at.run()).records["a"]?.output, { result: "I give up." });
});

test("each way a round dies is the death core has for it", async () => {
  const once = { type: "agent", goal: "answer", retry: { transient: 0, bounded: 0 } };
  const at = weef([
    { id: "wall", ...once, timeout: 1 }, { id: "cap", ...once, max_turns: 1 }, { id: "down", ...once }, { id: "gone", ...once },
  ], { wall: { holds: true }, cap: { sleep_before: 0 }, down: { error: "HTTP 503: no healthy upstream" }, gone: { exit: 3, stderr: "it broke" } });
  const { records } = await at.run();
  assert.deepEqual(["wall", "cap", "down", "gone"].map((id) => records[id]?.error_class), ["timeout", "cap_exhausted", "transport", "unknown"]);
  assert.match(records["gone"]?.error ?? "", /rc=3: it broke/u);
});

test("a death says every line but the ones Hermes says of itself", async () => {
  const stderr = "Warning: Unknown toolsets: web\nit broke\n   \u{1f4a1} Pick another with /model.\nand stopped";
  const at = weef([{ id: "a", type: "agent", goal: "answer", retry: { transient: 0 } }], { a: { exit: 3, stderr } });
  assert.match((await at.run()).records["a"]?.error ?? "", /rc=3: it broke \| and stopped$/u);
});

test("a hermes that is not there is a death and no hang", async () => {
  const at = weef([{ id: "a", type: "agent", goal: "answer", retry: { transient: 0 } }], {}, { WEEF_HERMES_BIN: "/nowhere/hermes" });
  assert.match((await at.run()).records["a"]?.error ?? "", /rc=127/u);
});

test("toolsets, which hermes-workflows has retired, and a profile that is not there are refused by name, and nothing starts", async () => {
  for (const [key, value] of Object.entries({ toolsets: ["web"], profile: "p" })) {
    const at = weef([{ id: "a", type: "agent", goal: "answer", [key]: value }], {});
    const { code, no } = await at.run();
    assert.equal(code, 2);
    assert.match(no, new RegExp(`node a\\W+${key}\\b`, "u"));
    assert.deepEqual(logOf(at.script), []);
  }
});

/** A Hermes home reached through a link, as `/tmp` is on macOS. */
const linkedHome = (): string => {
  const real = mkdtempSync(join(tmpdir(), "weef-hermes-home-"));
  const home = join(mkdtempSync(join(tmpdir(), "weef-hermes-link-")), "home");
  symlinkSync(real, home);
  return home;
};

test("a gate may check with a program from Hermes's own folders, and with none beside them", async () => {
  const home = linkedHome();
  const env = { HERMES_HOME: home, WF_ARGV_STABLE_ROOTS: "" };
  for (const [folder, code] of [["scripts", 0], ["plugins", 0], ["installs", 0], ["other", 2]] as const) {
    const check = join(home, folder, "check");
    mkdirSync(join(home, folder));
    writeFileSync(check, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const at = weef([{ id: "g", type: "gate", wait: { until_argv: [check], timeout_s: 20 } }, { id: "e", type: "echo", output: { ok: true }, after: ["g"] }], {}, env);
    const ran = await at.run();
    assert.equal(ran.code, code, `${folder}: ${ran.no}`);
    assert.equal((await at.say("validate", at.graph)).code, code, `the door of a graph: ${folder}`);
  }
});

test("a check whose judged file cannot start fails and names it, and the next of its name on PATH does not run", async () => {
  const home = linkedHome();
  const [ours, other] = [join(home, "scripts"), join(home, "other")];
  for (const [folder, first] of [[ours, "#!/nonexistent/interpreter"], [other, "#!/bin/sh"]] as const) {
    mkdirSync(folder);
    writeFileSync(join(folder, "prog"), `${first}\nexit 0\n`, { mode: 0o755 });
  }
  const at = weef([{ id: "g", type: "gate", wait: { until_argv: ["prog"], every_s: 1, timeout_s: 5 } }, { id: "e", type: "echo", output: { ok: true }, after: ["g"] }], {},
    { HERMES_HOME: home, WF_ARGV_STABLE_ROOTS: "", PATH: `${ours}:${other}:/usr/bin:/bin` });
  const gate = (await at.run()).records["g"];
  assert.equal(gate?.status, "failed");
  assert.match(String((gate.output as { readonly stderr_tail: string }).stderr_tail), new RegExp(join(ours, "prog"), "u"));
});

test("a model table that cannot be read is one line and no stack, and nothing starts", async () => {
  const at = weef([{ id: "a", type: "agent", goal: "answer" }], {}, { WEEF_MODEL_TABLE: "/nowhere/models.json" });
  const { no, code } = await at.run();
  assert.deepEqual([no, code], ["WEEF_MODEL_TABLE names /nowhere/models.json, which is not readable JSON", 2]);
  assert.deepEqual(logOf(at.script), []);
});

test("a command finds its home and its run by the names that the graphs of hermes-workflows know", async () => {
  const at = weef([{ id: "a", type: "exec", argv: ["/bin/sh", "-c", 'printf "%s\\n" "$HERMES_HOME" "$HERMES_WF_RUN_DIR" "$HERMES_WF_RUN_ID"; pwd'] }], {});
  const [home, dir, id, cwd] = String((await at.run()).records["a"]?.output).trim().split("\n");
  const real = (path: string | undefined): string => realpathSync(path ?? "");
  assert.deepEqual([real(home), real(dir), id], [real(dirname(at.graph)), real(cwd), basename(dirname(real(cwd)))]);
});

test("a provider Hermes does not know is refused with the names its config has, and one it knows goes through, also when the table does not list it", async () => {
  const graph = (provider: string): readonly object[] => [{ id: "a", type: "agent", goal: "answer", provider, model: "gpt-6-sol" }];
  const agents = { "*": { answer: { ok: true } } };
  const at = weef(graph("anthropic"), agents);
  // Hermes itself is asked which names it knows: the home has `house` in its table and `anthropic` built in.
  writeFileSync(at.script, JSON.stringify({ agents, config: { providers: { house: { base_url: "http://house.test/v1" } } }, providers: ["house", "anthropic"] }));
  writeFileSync(at.graph, JSON.stringify({ name: "t", nodes: graph("unknown-home") }));
  const refused = await at.run();
  assert.equal(refused.code, 2, refused.no);
  assert.match(refused.no, /step 'a': it names the provider 'unknown-home', and Hermes knows no such provider\. Its config has: house/u);
  assert.deepEqual(logOf(at.script), []);
  assert.deepEqual(providerCalls(at.script).map((argv) => argv.slice(argv.indexOf("weef-plugin"))), [["weef-plugin", "unknown-home"]]);
  // A provider that stands in no config of the home is the business of Hermes, and it knows this one.
  writeFileSync(at.graph, JSON.stringify({ name: "t", nodes: graph("anthropic") }));
  const letIn = await at.run();
  assert.equal(letIn.code, 0, letIn.no);
  assert.equal(letIn.records["a"]?.status, "done");
});

test("a home whose Hermes has no command for the providers refuses none of them", async () => {
  const agents = { "*": { answer: { ok: true } } };
  const at = weef([{ id: "a", type: "agent", goal: "answer", provider: "whatever-it-is", model: "gpt-6-sol" }], agents);
  writeFileSync(at.script, JSON.stringify({ agents, config: { providers: { house: { base_url: "http://house.test/v1" } } } }));
  const ran = await at.run();
  assert.equal(ran.code, 0, ran.no);
  assert.equal(ran.records["a"]?.status, "done");
  assert.equal(providerCalls(at.script).length, 1, "the command was tried once");
});

test("a provider command that prints its answer and then fails still refuses the provider it names", async () => {
  const agents = { "*": { answer: { ok: true } } };
  const at = weef([{ id: "a", type: "agent", goal: "answer", provider: "test-not-a-provider", model: "gpt-6-sol" }], agents);
  writeFileSync(at.script, JSON.stringify({ agents, config: { providers: { house: { base_url: "http://house.test/v1" } } }, providers: [], commandExit: 1 }));
  const refused = await at.run();
  assert.equal(refused.code, 2, refused.no);
  assert.match(refused.no, /step 'a': it names the provider 'test-not-a-provider', and Hermes knows no such provider\. Its config has: house/u);
  assert.deepEqual(logOf(at.script), []);
});

test("a graph without a provider asks Hermes for nothing but the names of its models", async () => {
  const at = weef([{ id: "a", type: "agent", goal: "answer", model: "gpt-5" }], { "*": { answer: { ok: true } } });
  await at.say("validate", at.graph);
  const calls = asked(at.script);
  assert.deepEqual(providerCalls(at.script), []);
  assert.deepEqual(calls.filter((argv) => argv.includes("providers")), []);
  assert.ok(calls.every((argv) => argv.includes("config") && argv.includes("get")), JSON.stringify(calls));
});

test("a step of a profile asks the Hermes of that profile, and answers with that profile's table", async () => {
  const agents = { "*": { answer: { ok: true } } };
  const at = weef([{ id: "a", type: "agent", goal: "answer", profile: "writer", provider: "column", model: "gpt-6-sol" }], agents);
  mkdirSync(join(at.dir, "profiles", "writer"), { recursive: true });
  writeFileSync(join(at.dir, "profiles", "writer", "config.yaml"), "");
  writeFileSync(join(at.dir, "profiles", "writer", "workflow_team.json"), JSON.stringify({ accept_from: ["default"] }));
  writeFileSync(at.script, JSON.stringify({
    agents, config: { providers: { house: { base_url: "http://house.test/v1" } } },
    profiles: { writer: { providers: { column: { base_url: "http://column.test/v1" } } } },
    providers: { "": ["house"], writer: ["column"] },
  }));
  const ran = await at.run();
  assert.equal(ran.code, 0, ran.no);
  assert.equal(ran.records["a"]?.status, "done");
  const calls = providerCalls(at.script);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.slice(0, 4), ["-p", "writer", "weef-plugin", "column"]);
  // The same name, asked of a step of the home itself, is not in the table of the home.
  const refused = weef([{ id: "a", type: "agent", goal: "answer", provider: "column", model: "gpt-6-sol" }], agents);
  writeFileSync(refused.script, JSON.stringify({
    agents, config: { providers: { house: { base_url: "http://house.test/v1" } } },
    profiles: { writer: { providers: { column: { base_url: "http://column.test/v1" } } } },
    providers: { "": ["house"], writer: ["column"] },
  }));
  const no = await refused.run();
  assert.equal(no.code, 2, no.no);
  assert.match(no.no, /step 'a': it names the provider 'column', and Hermes knows no such provider\. Its config has: house/u);
});

test("a provider that Hermes keeps a list of models for is not asked of it", async () => {
  const at = weef([{ id: "a", type: "agent", goal: "answer", provider: "house", model: "large" }], { "*": { answer: { ok: true } } });
  writeFileSync(join(at.dir, "provider_models_cache.json"), JSON.stringify({ house: { at: Math.floor(Date.now() / 1000), models: ["large", "small"] } }));
  writeFileSync(at.script, JSON.stringify({ agents: { "*": { answer: { ok: true } } }, config: { providers: { house: { base_url: "http://house.test/v1" } } }, providers: [] }));
  const ran = await at.run();
  assert.equal(ran.code, 0, ran.no);
  assert.equal(ran.records["a"]?.status, "done");
  assert.deepEqual(providerCalls(at.script), []);
});

test("a round whose Hermes has no login, or no key, is one to log in again, and the way to get one is said", () => {
  const init = JSON.stringify({ type: "system", subtype: "init", model: "some-model", session_id: "", timestamp: 1798405361722 });
  // What its start emits when no provider is configured: the guidance of `hermes setup` is led over to stderr, then the failed result.
  const failed = JSON.stringify({ type: "result", session_id: "", exit_code: 1, text: "", tokens: { input: 0, output: 0, total: 0, cache_read: 0, cache_write: 0 }, error: "credentials or agent init failed", duration_ms: 20, timestamp: 1798405361723 });
  const guidance = "hermes: source-update completion failed: an update is still running\n⚠ A previous `hermes update` pulled new code but did not restart running gateways.\n  Gateways may still be serving pre-update modules (mixed sys.modules).\n\nIt looks like Hermes isn't configured yet -- no API keys or providers found.\n\n  Run:  hermes setup\n\n\u2624 Hermes Setup — Non-interactive mode\n\nThe interactive wizard cannot be used here.\nConfigure Hermes using environment variables or config commands:\n  hermes config set model.provider custom\n  hermes config set model.base_url http://localhost:8080/v1\n  hermes config set model.default your-model-name\nOr set OPENROUTER_API_KEY (OpenRouter) / OPENAI_API_KEY (OpenAI) in your environment.\nRun 'hermes setup' in an interactive terminal to use the full wizard.\nError: credentials or agent init failed\nsession_id: \n";
  const heard = hermes.hear({ stdout: `${init}\n${failed}\n`, stderr: guidance });
  assert.deepEqual(heard.end, { kind: "model-error", detail: "not logged in: set the key of the provider in the environment, or run hermes setup (It looks like Hermes isn't configured yet -- no API keys or providers found.)", cause: "login" });
  assert.equal(deathClass(heard.end as never), "not_logged_in");
  // The provider itself turns the key away.
  const turned = JSON.stringify({ type: "result", session_id: "local-0000000000000000000000000000000000000000000000000000000000000000", exit_code: 1, text: "", tokens: { input: 10, output: 0, total: 10, cache_read: 0, cache_write: 0 }, error: "Error code: 401 - {'error': {'message': 'Invalid API key'}}", duration_ms: 20, timestamp: 1798405361723 });
  const refused = hermes.hear({ stdout: `${init}\n${turned}\n`, stderr: "Session: local-00\n" });
  assert.deepEqual(refused.end, { kind: "model-error", detail: "not logged in: set the key of the provider in the environment, or run hermes setup (Error code: 401 - {'error': {'message': 'Invalid API key'}})", cause: "login" });
  // A profile with no provider of its own says which profile, and what to run for it.
  const profile = hermes.hear({ stdout: `${init}\n${failed}\n`, stderr: "Profile 'writer' has no model provider set. Provider selection is per profile: run `hermes -p writer model` or set model.provider in /tmp/h/config.yaml.\nError: credentials or agent init failed\n" });
  assert.deepEqual(profile.end, { kind: "model-error", detail: "not logged in: set the key of the provider in the environment, or run hermes setup (Profile 'writer' has no model provider set. Provider selection is per profile: run `hermes -p writer model` or set model.provider in /tmp/h/config.yaml.)", cause: "login" });
  // One that broke before it came to a model, for a reason that is not a login, stays a death one cannot fix by logging in.
  const broken = hermes.hear({ stdout: `${init}\n${failed}\n`, stderr: "Error: credentials or agent init failed\n" });
  assert.deepEqual(broken.end, { kind: "exit", code: 1, capture: "credentials or agent init failed" });
  // A provider that is set without its key or login fails inside the round, not at the setup guard.
  for (const error of [
    "Provider 'openrouter' is set in config.yaml but no API key was found. Set the OPENROUTER_API_KEY environment variable, or switch to a different provider with `hermes model`.",
    "Provider 'openai' is set in config.yaml but no credentials were found. Run `hermes auth add openai` to sign in, or switch to a different provider with `hermes model`.",
    "Hermes is not logged into Nous Portal.",
    "No LLM provider configured. Run `hermes model` to select a provider, or run `hermes setup` for first-time configuration.",
  ]) {
    const row = JSON.stringify({ type: "result", session_id: "local-1", exit_code: 1, text: "", tokens: { input: 0, output: 0, total: 0, cache_read: 0, cache_write: 0 }, error });
    const said = hermes.hear({ stdout: `${init}\n${row}\n`, stderr: "Session: local-1\n" });
    assert.equal(typeof said.end === "object" ? said.end.kind : undefined, "model-error", error);
    assert.equal((said.end as { readonly cause?: string }).cause, "login", error);
    assert.equal(deathClass(said.end as never), "not_logged_in", error);
  }
});

test("WEEF_HERMES_BIN is enough when no hermes is on the PATH, and one that is missing is named", async () => {
  const bare = { PATH: (process.env["PATH"] ?? "").split(":").filter((dir) => dir !== "" && !existsSync(join(dir, "hermes"))).join(":") };
  const at = weef([{ id: "a", type: "agent", goal: "answer" }], { a: { answer: { ok: true } } }, bare);
  const ran = await at.run();
  assert.equal(ran.code, 0, ran.no);
  assert.equal(ran.records["a"]?.status, "done", String(ran.records["a"]?.error ?? ran.no));
  const gone = weef([{ id: "a", type: "agent", goal: "answer", retry: { transient: 0 } }], {}, { ...bare, WEEF_HERMES_BIN: "/nowhere/hermes" });
  const died = await gone.run();
  assert.match(died.records["a"]?.error ?? "", /rc=127.*nowhere\/hermes/u);
});

test("each sentence of Hermes for a login at its limit is one, with the end that it names, and no other words are", () => {
  const was = process.env["TZ"];
  const heard = (error: string, stderr = "") => hermes.hear({ stderr, stdout: JSON.stringify({ type: "result", session_id: "s", exit_code: 1, text: "", tokens: {}, error, duration_ms: 1, timestamp: 2 }) }).end;
  const untilMs = Date.parse("2026-12-31T07:37:00Z");
  try {
    // Python prints a zone without a name of its own as its offset.
    for (const [zone, when] of [["UTC", "2026-12-31 07:36 UTC"], ["America/Chicago", "2026-12-31 01:36 CST"], ["Asia/Shanghai", "2026-12-31 15:36 CST"], ["Asia/Dubai", "2026-12-31 11:36 +04"], ["Asia/Kolkata", "2026-12-31 13:06 IST"]] as const) {
      process.env["TZ"] = zone;
      for (const [said, end] of [
        [`Every Anthropic credential is rate-limited for claude-opus until ${when}; other Claude models remain available (see \`hermes auth list\`).`, { untilMs }],
        [`The Anthropic credential in use is rate-limited for every Claude model (a credential-wide 429) until ${when}. Wait for the reset, use a different Anthropic key or login, or switch provider with \`hermes model\`.`, { untilMs }],
        [`Provider 'zai' is set in config.yaml but its only credential is cooling down after a rate limit / quota error (429); the next one resets at ${when}. Wait for the reset, add another credential with \`hermes auth add zai\`, or switch to a different provider with \`hermes model\`.`, { untilMs }],
        [`Provider 'zai' is set in config.yaml but all 3 credentials for this address are cooling down after a rate limit / quota error (429); the next one resets at ${when}. Wait for the reset, add another credential with \`hermes auth add zai\`, or switch to a different provider with \`hermes model\`.`, { untilMs }],
        ["Anthropic credentials are rate-limited for claude-opus; other Claude models remain available (see `hermes auth list`).", {}],
      ] as const) {
        const limit = { kind: "model-error", detail: said, cause: "limit", ...end };
        assert.deepEqual(heard(said), limit, zone);
        assert.deepEqual(heard("credentials or agent init failed", `Warning: something else\n${said}\n`), limit, `${zone}, on stderr`);
        // Part of a longer text, it is what an agent or a provider quotes.
        assert.deepEqual(heard(`HTTP 429: ${said}`), { kind: "model-error", detail: `HTTP 429: ${said}`, cause: 429 }, zone);
      }
    }
  } finally {
    if (was === undefined) delete process.env["TZ"]; else process.env["TZ"] = was;
  }
  for (const error of ["HTTP 429: Rate limit reached for requests", "HTTP 429: Insufficient balance. Please recharge.", "HTTP 403: invalid rate limit configuration"]) {
    assert.deepEqual(heard(error), { kind: "model-error", detail: error, cause: Number(error.slice(5, 8)) });
  }
});
