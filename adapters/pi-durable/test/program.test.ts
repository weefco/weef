// Graphs run by the real `weef`, with the pi-durable adapter talking to an OpenAI-compatible endpoint of the test's own.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type ServerResponse } from "node:http";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { bareEnv } from "../../../packages/host/test/support/env.ts";

const CLI = join(import.meta.dirname, "../../../packages/host/src/cli.ts");
const ADAPTER = join(import.meta.dirname, "../src/index.ts");
const SECRET = "sk-test-only-not-a-real-key-0123456789";

type Said = { readonly code: number | null; readonly stderr: string; readonly out: any };
type Message = { readonly role?: string; readonly content?: unknown; readonly tool_calls?: unknown[] };
type Chat = { readonly messages?: readonly Message[]; readonly reasoning_effort?: unknown };
type Reply =
  | { readonly text: string; readonly finish?: string; readonly output?: number }
  | { readonly tool: string; readonly command: string }
  | { readonly error: number; readonly body: string };

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((one) => textOf(one)).join("\n");
  if (typeof content === "object" && content !== null) {
    const part = content as { readonly text?: unknown };
    return typeof part.text === "string" ? part.text : "";
  }
  return "";
};

/** One SSE reply as an OpenAI-compatible server writes it. */
function answer(res: ServerResponse, reply: Reply): void {
  if ("error" in reply) {
    res.writeHead(reply.error, { "content-type": "application/json" });
    res.end(reply.body);
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = (delta: object, finish: string | null = null, usage?: object): void => {
    res.write(`data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "test", choices: [{ index: 0, delta, finish_reason: finish }], ...(usage === undefined ? {} : { usage }) })}\n\n`);
  };
  if ("tool" in reply) {
    chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${String(Math.random()).slice(2)}`, type: "function", function: { name: reply.tool, arguments: JSON.stringify({ command: reply.command }) } }] });
    chunk({}, "tool_calls", { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 });
  } else {
    const output = reply.output ?? 10;
    chunk({ role: "assistant", content: reply.text });
    chunk({}, reply.finish ?? "stop", { prompt_tokens: 100, completion_tokens: output, total_tokens: 100 + output });
  }
  res.end("data: [DONE]\n\n");
}

/** A server of the test's own; each request is answered by `on`, and the server is closed when the test is done. */
async function serve(on: (chat: Chat, call: number, res: ServerResponse) => void | Promise<void>): Promise<{
  readonly url: string;
  readonly close: () => Promise<void>;
}> {
  let calls = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (part) => { body += String(part); });
    req.on("end", () => {
      calls += 1;
      const call = calls;
      void Promise.resolve(on(JSON.parse(body) as Chat, call, res)).catch((why: unknown) => {
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: why instanceof Error ? why.message : String(why) } }));
      });
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as { readonly port: number }).port;
  return {
    url: `http://127.0.0.1:${String(port)}/v1`,
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  };
}

/** A weef home with the pi-durable adapter configured, the endpoint set, and the command over it. */
function homeOf(url: string, more: Readonly<Record<string, string>> = {}) {
  const home = mkdtempSync(join(tmpdir(), "weef-durable-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({
    harnesses: { "pi-durable": { module: ADAPTER } }, on: "pi-durable", seats: 0,
  }));
  const env: Record<string, string> = { ...bareEnv(), ...more };
  delete env["WEEF_GATE_ID"];
  delete env["WEEF_MAX_DEPTH"];
  Object.assign(env, {
    WEEF_HOME: home,
    WEEF_PI_BASE_URL: url,
    WEEF_PI_API_KEY_ENV: "TEST_KEY",
    WEEF_PI_MODELS: "test",
    TEST_KEY: SECRET,
  });
  const weef = (...args: readonly string[]): Promise<Said> => new Promise((done, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: home, env, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    const text = { stdout: "", stderr: "" };
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { text.stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { text.stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      done({ code, stderr: text.stderr, out: text.stdout === "" ? undefined : JSON.parse(text.stdout) as unknown });
    });
  });
  const ok = async (...args: readonly string[]): Promise<any> => {
    const { code, stderr, out } = await weef(...args);
    assert.equal(code, 0, `${args.join(" ")}: ${stderr}${JSON.stringify(out)}`);
    return out;
  };
  let graphs = 0;
  const run = async (nodes: readonly object[], ...args: readonly string[]): Promise<string> => {
    graphs += 1;
    const file = join(home, `graph-${String(graphs)}.json`);
    writeFileSync(file, JSON.stringify({ name: "pi-durable-test", nodes }));
    return String((await ok("run", file, ...args)).run);
  };
  return { home, env, weef, ok, run };
}

const agent = (id: string, more: object = {}): object => ({ id, type: "agent", goal: `Do ${id}.`, retry: { transient: 0, bounded: 0 }, ...more });
const until = async <T>(look: () => T | Promise<T>, is: (seen: T) => boolean): Promise<T> => {
  for (let tries = 0; tries < 400; tries += 1) {
    const seen = await look();
    if (is(seen)) return seen;
    await sleep(50);
  }
  return look();
};

const filesIn = (dir: string): readonly string[] => existsSync(dir)
  ? readdirSync(dir).flatMap((name) => {
    const at = join(dir, name);
    return statSync(at).isDirectory() ? filesIn(at) : [at];
  }) : [];

test("a step whose reply misses its schema is corrected in the same Pi Durable session", async () => {
  const chats: Chat[] = [];
  const server = await serve((chat, call, res) => {
    chats.push(chat);
    answer(res, { text: call === 1 ? "{\"wrong\":1}" : "{\"n\":1}" });
  });
  try {
    const at = homeOf(server.url);
    const schema = { type: "object", required: ["n"], properties: { n: { type: "integer" } } };
    const run = await at.run([agent("a", { schema })], "--model", "openai-compatible/test");
    const done = await at.weef("wait", run);
    assert.equal(done.code, 0, `${done.stderr}${JSON.stringify(done.out)}`);
    assert.deepEqual([done.out.status, done.out.steps.a.state], ["done", "done"]);
    const record = JSON.parse(readFileSync(join(at.home, "runs", run, "run", "nodes", "a.json"), "utf8")) as { readonly output?: unknown };
    assert.deepEqual(record.output, { n: 1 });
    assert.equal(chats.length, 2, "the correction was asked in a second round");
    assert.ok(chats[1]?.messages?.some((message) => message.role === "assistant" && textOf(message.content).includes("wrong")),
      `the correction was not asked in the first conversation: ${JSON.stringify(chats[1]?.messages)}`);
    assert.equal(readdirSync(join(at.home, "runs", run, "pi")).filter((name) => name.endsWith(".sqlite")).length, 1,
      "the correction went into the session's one SQLite store");
  } finally {
    await server.close();
  }
});

test("three agents of one run work at once, each in its own session and store file", async () => {
  let arrived = 0;
  let peak = 0;
  let release: (() => void) | undefined;
  const all = new Promise<void>((ok) => { release = ok; });
  const server = await serve(async (_chat, _call, res) => {
    arrived += 1;
    peak = Math.max(peak, arrived);
    if (arrived >= 3) release?.();
    await Promise.race([all, sleep(8_000).then(() => { throw new Error(`only ${String(arrived)} agents reached the endpoint`); })]);
    answer(res, { text: "{\"ok\":true}" });
  });
  try {
    const at = homeOf(server.url);
    const run = await at.run([agent("a"), agent("b"), agent("c")], "--model", "openai-compatible/test");
    const done = await at.weef("wait", run);
    assert.equal(done.code, 0, `${done.stderr}${JSON.stringify(done.out)}`);
    assert.equal(done.out.status, "done");
    assert.equal(peak, 3, "the three agents were not at the endpoint together");
    assert.equal(arrived, 3);
    const stores = readdirSync(join(at.home, "runs", run, "pi")).filter((name) => name.endsWith(".sqlite"));
    assert.equal(stores.length, 3, `each agent owns its own SQLite store file: ${stores.join(", ")}`);
  } finally {
    await server.close();
  }
});

test("a round killed by SIGKILL in the middle of a tool goes on in the same session, and its tool ran once", async () => {
  const ledger = join(mkdtempSync(join(tmpdir(), "weef-durable-kill-")), "ledger");
  let calls = 0;
  const chats: Chat[] = [];
  const server = await serve((chat, call, res) => {
    calls = call;
    chats.push(chat);
    if (call === 1) answer(res, { tool: "bash", command: `echo ran >> '${ledger}'; sleep 30` });
    else answer(res, { text: "{\"ok\":true}" });
  });
  try {
    const at = homeOf(server.url);
    const run = await at.run([agent("b")], "--model", "openai-compatible/test");
    const rounds = join(at.home, "runs", run, "rounds");
    // The round's folder is named after the step, the life and the round; find the one with the pid.
    const roundDir = (): string => existsSync(rounds)
      ? readdirSync(rounds).map((name) => join(rounds, name)).find((dir) => existsSync(join(dir, "pid")) && existsSync(join(dir, "prompt.json"))) ?? ""
      : "";
    await until(() => existsSync(ledger) && readFileSync(ledger, "utf8").includes("ran"), (yes) => yes);
    await sleep(150);
    const dir = await until(roundDir, (one) => one !== "");
    const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    assert.ok(pid > 0, `no pid in ${dir}`);
    process.kill(-pid, "SIGKILL");
    const done = await at.weef("wait", run);
    assert.equal(done.code, 0, `${done.stderr}${JSON.stringify(done.out)}`);
    assert.equal(done.out.status, "done");
    const lines = readFileSync(ledger, "utf8").split("\n").filter((line) => line !== "");
    assert.deepEqual(lines, ["ran"], "the tool of the interrupted round ran again");
    assert.ok(calls >= 2, "the round that went on did not ask the endpoint again");
    assert.ok(chats[1]?.messages?.some((message) => message.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0),
      `the next round did not go on in the conversation with the interrupted tool: ${JSON.stringify(chats[1]?.messages)}`);
    const sessionOf = (at2: string): string | undefined => {
      const said = readFileSync(join(at2, "stdout"), "utf8").split("\n").filter((line) => line.startsWith("{"));
      return said.map((line) => JSON.parse(line) as { readonly type?: string; readonly id?: string }).find((one) => one.type === "session")?.id;
    };
    const sessions = readdirSync(rounds).map((name) => sessionOf(join(rounds, name))).filter((id): id is string => id !== undefined);
    assert.ok(sessions.length >= 2, `the killed round was not followed by another: ${JSON.stringify(sessions)}`);
    assert.equal(new Set(sessions).size, 1, `the rounds did not go on in one session: ${JSON.stringify(sessions)}`);
    assert.equal(readdirSync(join(at.home, "runs", run, "pi")).filter((name) => name.endsWith(".sqlite")).length, 1);
  } finally {
    await server.close();
  }
});

test("a tool-using round spends its session total, not its replies twice", async () => {
  const server = await serve((_chat, call, res) => {
    if (call === 1) answer(res, { tool: "bash", command: "echo hi" });
    else answer(res, { text: "{\"ok\":true}" });
  });
  try {
    const at = homeOf(server.url);
    const run = await at.run([agent("a")], "--model", "openai-compatible/test");
    const done = await at.weef("wait", run);
    assert.equal(done.code, 0, `${done.stderr}${JSON.stringify(done.out)}`);
    assert.equal(done.out.status, "done");
    assert.equal(done.out.spend, 220);
    const record = JSON.parse(readFileSync(join(at.home, "runs", run, "run", "nodes", "a.json"), "utf8")) as { readonly spend?: number };
    assert.equal(record.spend, 220);
  } finally {
    await server.close();
  }
});

test("a step that reasons high sends a reasoning effort to an endpoint that allows one", async () => {
  const chats: Chat[] = [];
  const server = await serve((chat, _call, res) => {
    chats.push(chat);
    answer(res, { text: "{\"ok\":true}" });
  });
  try {
    const at = homeOf(server.url, { WEEF_PI_REASONING: "true" });
    const run = await at.run([agent("a", { reasoning: "high" })], "--model", "openai-compatible/test");
    const done = await at.weef("wait", run);
    assert.equal(done.code, 0, `${done.stderr}${JSON.stringify(done.out)}`);
    assert.equal(done.out.status, "done");
    assert.equal(chats[0]?.reasoning_effort, "high");
  } finally {
    await server.close();
  }
});

test("the env of a command in a tool call carries no key, and keeps the rest of the agent's shell", async () => {
  const seen: string[] = [];
  const server = await serve((chat, call, res) => {
    if (call === 1) {
      answer(res, { tool: "bash", command: "env" });
      return;
    }
    for (const message of chat.messages ?? []) if (message.role === "tool") seen.push(textOf(message.content));
    answer(res, { text: "{\"ok\":true}" });
  });
  try {
    const at = homeOf(server.url, { WEEF_TEST_KEEP: "kept-value" });
    const run = await at.run([agent("a")], "--model", "openai-compatible/test");
    const done = await at.weef("wait", run);
    assert.equal(done.out.status, "done");
    const text = seen.join("\n");
    assert.ok(text.length > 0, "the server never saw the tool result");
    assert.ok(!text.includes(SECRET), "the provider key appeared in the agent's command environment");
    assert.ok(!/^TEST_KEY=/mu.test(text), "the provider key variable appeared in the agent's command environment");
    assert.ok(text.includes("WEEF_TEST_KEEP=kept-value"), "the agent's shell lost a variable that is no key");
  } finally {
    await server.close();
  }
});

test("a provider error that repeats the key is stored and printed without it", async () => {
  const server = await serve((_chat, _call, res) => {
    answer(res, { error: 503, body: JSON.stringify({ error: { message: `service unavailable for key ${SECRET} and Bearer ${SECRET}` } }) });
  });
  try {
    const at = homeOf(server.url);
    const run = await at.run([agent("a")], "--model", "openai-compatible/test");
    const done = await at.weef("wait", run);
    assert.equal(done.out.status, "failed");
    assert.ok(String(done.out.steps.a.error).includes("[redacted]"), `the error did not mark the redaction: ${String(done.out.steps.a.error)}`);
    assert.ok(!JSON.stringify(done.out).includes(SECRET), "the run command printed the key");
    for (const file of filesIn(join(at.home, "runs", run))) {
      assert.ok(!readFileSync(file).includes(Buffer.from(SECRET)), `the key was written to ${file}`);
    }
  } finally {
    await server.close();
  }
});

test("a step that names no model ends at once, and its line reaches the reader", async () => {
  const server = await serve(() => { throw new Error("no request should be made without a model"); });
  try {
    const at = homeOf(server.url);
    const began = Date.now();
    const run = await at.run([agent("a")]);
    const done = await at.weef("wait", run);
    const took = Date.now() - began;
    assert.equal(done.out.status, "failed");
    assert.match(String(done.out.steps.a.error), /no model was named/u);
    assert.ok(took < 15_000, `a step with no model took ${String(took)} ms`);
    const rounds = join(at.home, "runs", run, "rounds");
    const stdout = readdirSync(rounds).map((name) => readFileSync(join(rounds, name, "stdout"), "utf8")).join("\n");
    assert.match(stdout, /"type":"end"/u, "the program's end line never reached the round's stdout");
  } finally {
    await server.close();
  }
});

test("the last line a command prints survives on stdout and stderr when the shell leaves a child behind", async () => {
  const seen: string[] = [];
  const server = await serve((chat, call, res) => {
    if (call === 1) {
      answer(res, {
        tool: "bash",
        command: "printf 'first-out\\n'; ( sleep 0.2; printf 'last-out\\n' ) & printf 'first-err\\n' >&2; ( sleep 0.2; printf 'last-err\\n' >&2 ) & exit 7",
      });
      return;
    }
    for (const message of chat.messages ?? []) if (message.role === "tool") seen.push(textOf(message.content));
    answer(res, { text: "{\"ok\":true}" });
  });
  try {
    const at = homeOf(server.url);
    const run = await at.run([agent("a")], "--model", "openai-compatible/test");
    const done = await at.weef("wait", run);
    assert.equal(done.code, 0, `${done.stderr}${JSON.stringify(done.out)}`);
    assert.equal(done.out.status, "done");
    const text = seen.join("\n");
    assert.match(text, /last-out/u, `the last stdout line was lost: ${text}`);
    assert.match(text, /last-err/u, `the last stderr line was lost: ${text}`);
  } finally {
    await server.close();
  }
});

test("an error in a command names the line the agent wrote it on", async () => {
  const seen: string[] = [];
  const command = "{ no-such-first; } 2>&1\n# a comment\n{ no-such-third; } 2>&1";
  const bash = existsSync("/bin/bash") ? "/bin/bash" : "bash";
  const asked = spawnSync(bash, ["-c", command], { encoding: "utf8" });
  const bare = `${asked.stdout}${asked.stderr}`;
  const wanted = [...bare.matchAll(/line (\d+): (no-such-\w+)/gmu)].map(([, line, name]) => [name, Number(line)]);
  const server = await serve((chat, call, res) => {
    if (call === 1) {
      answer(res, { tool: "bash", command });
      return;
    }
    for (const message of chat.messages ?? []) if (message.role === "tool") seen.push(textOf(message.content));
    answer(res, { text: "{\"ok\":true}" });
  });
  try {
    const at = homeOf(server.url);
    const run = await at.run([agent("a")], "--model", "openai-compatible/test");
    const done = await at.weef("wait", run);
    assert.equal(done.code, 0, `${done.stderr}${JSON.stringify(done.out)}`);
    assert.equal(done.out.status, "done");
    const text = seen.join("\n");
    const lines = [...text.matchAll(/line (\d+): (no-such-\w+)/gmu)].map(([, line, name]) => [name, Number(line)]);
    assert.ok(wanted.some(([name]) => name === "no-such-third"), bare);
    assert.deepEqual(lines, wanted, text);
  } finally {
    await server.close();
  }
});

test("a model or provider that is not there is a model error not tried again, naming what there is", async () => {
  let asked = 0;
  const server = await serve((_chat, call, res) => {
    asked = call;
    answer(res, { text: "{\"ok\":true}" });
  });
  try {
    const at = homeOf(server.url);
    const cases: readonly [string, string, RegExp][] = [
      ["an unlisted model", "openai-compatible/other", /unknown model 'openai-compatible\/other'.*'openai-compatible\/test'/u],
      ["a provider that is not there", "not-a-provider/x", /unknown provider 'not-a-provider'.*openai-compatible.*WEEF_PI_BASE_URL/u],
      ["a model its provider does not have", "deepseek/no-such-id", /unknown model 'deepseek\/no-such-id'.*deepseek-flash/u],
    ];
    for (const [what, model, expected] of cases) {
      const run = await at.run([agent("a", { retry: { transient: 2, bounded: 2 } })], "--model", model);
      const done = await at.weef("wait", run);
      assert.equal(done.out.status, "failed", what);
      assert.equal(done.out.steps.a.errorClass, "unresolved_model", what);
      assert.match(String(done.out.steps.a.error), expected, what);
      const record = JSON.parse(readFileSync(join(at.home, "runs", run, "run", "nodes", "a.json"), "utf8")) as { readonly attempts?: unknown };
      assert.equal(record.attempts, 1, `${what} was tried again`);
    }
    assert.equal(asked, 0, "a model that is not there reached the endpoint");
  } finally {
    await server.close();
  }
});

test("a 429 of an account at its limit is quota_exhausted and is not tried again", async () => {
  let asked = 0;
  const server = await serve((_chat, call, res) => {
    asked = call;
    answer(res, { error: 429, body: JSON.stringify({ error: { message: "insufficient_quota" } }) });
  });
  try {
    const at = homeOf(server.url);
    const run = await at.run([agent("a", { retry: { transient: 1, bounded: 0 } })], "--model", "openai-compatible/test");
    const done = await at.weef("wait", run);
    assert.equal(done.out.status, "failed");
    assert.equal(done.out.steps.a.errorClass, "quota_exhausted");
    assert.equal(asked, 1, "a spent account was asked again");
  } finally {
    await server.close();
  }
});

test("a 429 of too many requests is tried again", async () => {
  let asked = 0;
  const server = await serve((_chat, call, res) => {
    asked = call;
    if (call === 1) answer(res, { error: 429, body: JSON.stringify({ error: { message: "too many requests" } }) });
    else answer(res, { text: "{\"ok\":true}" });
  });
  try {
    const at = homeOf(server.url);
    const run = await at.run([agent("a", { retry: { transient: 1, bounded: 0 } })], "--model", "openai-compatible/test");
    const done = await at.weef("wait", run);
    assert.equal(done.code, 0, `${done.stderr}${JSON.stringify(done.out)}`);
    assert.equal(done.out.status, "done");
    assert.equal(asked, 2, "a request that was rate limited was not tried again");
  } finally {
    await server.close();
  }
});

test("a connection cut in the middle of a reply is tried again", async () => {
  let asked = 0;
  const server = await serve((_chat, call, res) => {
    asked = call;
    if (call === 1) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "test", choices: [{ index: 0, delta: { role: "assistant", content: "Let me" }, finish_reason: null }] })}\n\n`);
      setTimeout(() => { res.socket?.resetAndDestroy(); }, 50);
      return;
    }
    answer(res, { text: "{\"ok\":true}" });
  });
  try {
    const at = homeOf(server.url);
    const run = await at.run([agent("a", { retry: { transient: 1, bounded: 0 } })], "--model", "openai-compatible/test");
    const done = await at.weef("wait", run);
    assert.equal(done.code, 0, `${done.stderr}${JSON.stringify(done.out)}`);
    assert.equal(done.out.status, "done");
    assert.equal(asked, 2, "a reply cut in the middle was not tried again");
  } finally {
    await server.close();
  }
});

test("a reply the model cut off at its output limit is a model error, like the Pi adapter's", async () => {
  const server = await serve((_chat, _call, res) => {
    answer(res, { text: "{\"ok\":", finish: "length", output: 77 });
  });
  try {
    const at = homeOf(server.url);
    const run = await at.run([agent("a")], "--model", "openai-compatible/test");
    const done = await at.weef("wait", run);
    assert.equal(done.out.status, "failed");
    assert.match(String(done.out.steps.a.error), /the reply was cut off at the output limit of the model, after 77 tokens/u);
  } finally {
    await server.close();
  }
});
