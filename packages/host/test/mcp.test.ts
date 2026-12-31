import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { agent, box, client, driversOf, until } from "./support/box.ts";

/** An agent that is at work until its run is known here: there is news of one that is quicker, in the very reply to `run`. */
const PATIENT = { "a#0": { says: { ok: true }, waitsFor: "a" } };

test("a session starts a run, waits for it and hears its news once", async (t) => {
  const { env, file } = box(PATIENT);
  const { hello, ask, weef, close } = await client(t, env);
  assert.equal(hello.result.serverInfo.name, "weef");
  assert.equal(hello.result.serverInfo.version, (JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")) as { readonly version: string }).version, "the version of the host package");
  const { result: { tools } } = await ask("tools/list", {});
  assert.deepEqual(tools.map(({ name, inputSchema }: any) => [name, inputSchema.type]), [["weef", "object"]]);
  const { run, on } = await weef({ action: "run", graph: { name: "m", nodes: [agent("a"), { id: "go", type: "gate", question: "Ship it?", options: ["yes", "no"], after: ["a"] }] } });
  assert.equal(on, "standin");
  file("a.go", "");
  const held = await weef({ action: "wait", run });
  assert.equal((held.reply ?? held).status, "held");
  // What `wait` has shown it is no news any more.
  assert.equal((await weef({ action: "status", run })).news, undefined);
  // The run may be over before the reply is written, which then has the news already.
  const released = await weef({ action: "release", run, gate: "go", answer: "yes" });
  const { news } = released.news === undefined ? await until(() => weef({ action: "list" }), (said) => said.news !== undefined) : released;
  assert.match(news, /The run is over: done/u);
  assert.equal((await weef({ action: "list" })).news, undefined);
  assert.equal(await close(), 0);
});

test("news that was being told when its teller died is told again", async (t) => {
  const { env, file, weefAs } = box(PATIENT);
  const { weef, close } = await client(t, env);
  const { run } = await weef({ action: "run", graph: { name: "m", nodes: [agent("a")] } });
  file("a.go", "");
  await weefAs({}, "wait", run);
  const dies = { BUN_OPTIONS: `--preload ${join(import.meta.dirname, "support/die-at-commit.mjs")}`, WEEF_DIE_AT: "1", WEEF_DIE_AFTER: "0" };
  assert.equal((await weefAs({ ...dies, STANDIN_SESSION: "s1" }, "inbox")).code, null);
  assert.match((await weef({ action: "list" })).news, /The run is over: done/u);
  await close();
});

test("news that another process was telling as the session called is told with a later call when that process dies", async (t) => {
  const { home, env, file, weefAs } = box(PATIENT);
  const { weef, close } = await client(t, env);
  const { run } = await weef({ action: "run", graph: { name: "m", nodes: [agent("a")] } });
  file("a.go", "");
  await weefAs({}, "wait", run);
  await until(() => driversOf(run), ({ length }) => length === 0);
  const held = join(home, "held");
  const dies = { BUN_OPTIONS: `--preload ${join(import.meta.dirname, "support/die-at-commit.mjs")}`, WEEF_DIE_AT: "1", WEEF_DIE_AFTER: "0", WEEF_HELD: held };
  const teller = weefAs({ ...dies, STANDIN_SESSION: "s1" }, "inbox");
  await until(() => existsSync(held), (is) => is);
  assert.equal((await weef({ action: "list" })).news, undefined, "it is told by the other one");
  rmSync(held);
  assert.equal((await teller).code, null);
  assert.match((await weef({ action: "list" })).news ?? "", /The run is over: done/u);
  await close();
});

test("a no comes back as an answer that says why", async (t) => {
  const { env } = box();
  const { weef, close } = await client(t, env);
  assert.match((await weef({ action: "status", run: "nosuch" })).refused.error, /there is no run 'nosuch'/u);
  assert.equal((await weef({ action: "run", graph: { name: "m", nodes: [{ id: "a", type: "agent" }] } })).refused.errorType, "graph_invalid");
  await close();
});

test("a refusal is an error of the tool, and its text is the JSON of the refusal and not a JSON string", async (t) => {
  const { env } = box();
  const { ask, close } = await client(t, env);
  const said = await ask("tools/call", { name: "weef", arguments: { action: "status", run: "nosuch" }, _meta: { standinSession: "s1" } });
  assert.equal(said.result.isError, true, JSON.stringify(said));
  const text = said.result.content[0].text as string;
  const parsed = JSON.parse(text) as { readonly refused?: { readonly errorType?: string; readonly error?: string } };
  assert.equal(parsed.refused?.errorType, "refused");
  assert.match(parsed.refused?.error ?? "", /there is no run 'nosuch'/u);
  assert.deepEqual([typeof text, text.trim().startsWith("{")], ["string", true], "the text is JSON itself");
  // A call that does what it says is no error.
  const listed = await ask("tools/call", { name: "weef", arguments: { action: "list" }, _meta: { standinSession: "s1" } });
  assert.equal(listed.result.isError, false);
  await close();
});

test("a field that the tool does not know is refused by its name, and nothing starts", async (t) => {
  const { env, runs } = box();
  const { ask, close } = await client(t, env);
  const said = await ask("tools/call", { name: "weef", arguments: { action: "run", graph: { name: "m", nodes: [agent("a")] }, dryRun: true }, _meta: { standinSession: "s1" } });
  assert.deepEqual(runs(), [], JSON.stringify(said));
  assert.match(JSON.stringify(said), /dryRun/u);
  await close();
});

const MARK = { action: "run", graph: { name: "m", nodes: [{ id: "x", type: "exec", argv: ["/bin/echo"] }] } };

test("`wait` takes a timeout_s only from 0 to a day, and a number at that", async (t) => {
  const { env, file } = box(PATIENT);
  const { weef, ask, close } = await client(t, env);
  const { run } = await weef({ action: "run", graph: { name: "m", nodes: [agent("a")] } });
  for (const bad of ["NaN", "Infinity", -1, 3000000000]) {
    const said = await ask("tools/call", { name: "weef", arguments: { action: "wait", run, timeout_s: bad }, _meta: { standinSession: "s1" } });
    const error = said.error as { readonly code?: number; readonly message?: string };
    assert.equal(error.code, -32602, `${String(bad)}: ${JSON.stringify(said)}`);
    assert.match(String(error.message), /timeout_s/u, String(bad));
  }
  // Zero comes back at once, with the run as it stands, and so does a time too small to wait for.
  const zero = await weef({ action: "wait", run, timeout_s: 0 });
  assert.equal((zero.reply ?? zero).status, "running");
  const tiny = await weef({ action: "wait", run, timeout_s: 1e-9 });
  assert.equal((tiny.reply ?? tiny).status, "running");
  // A day is a time: the call stays open while the run holds, and answers once the run moves.
  let answered = false;
  const held = ask("tools/call", { name: "weef", arguments: { action: "wait", run, timeout_s: 86400 }, _meta: { standinSession: "s1" } }).finally(() => { answered = true; });
  await sleep(300);
  assert.equal(answered, false);
  file("a.go", "");
  const { result } = await held;
  assert.equal(JSON.parse(result.content[0].text).status, "done");
  await close();
});

test("a command waits for the yes of the person at the client", async (t) => {
  const { env } = box();
  let asked = "";
  const { weef, close } = await client(t, env, (message) => { asked = message; return { action: "accept", content: { allow: true } }; });
  // The command may be through before the call is, and then the news of it comes along.
  const started = await weef(MARK);
  const { run } = started.reply ?? started;
  assert.match(asked, /\/bin\/echo/u);
  const over = await weef({ action: "wait", run });
  assert.equal((over.reply ?? over).status, "done");
  await close();
});

for (const [who, answers] of [
  ["a person who says no", () => ({ action: "decline" })], ["a person who sends it off without a yes", () => ({ action: "accept", content: { allow: false } })],
  ["a person who closes the question", () => ({ action: "cancel" })], ["a client that cannot ask", undefined],
] as const) test(`no command runs for ${who}`, async (t) => {
  const { env, runs } = box();
  const { weef, close } = await client(t, env, answers);
  const { refused } = await weef(MARK);
  assert.equal(refused.errorType, "exec_approval_required");
  assert.doesNotMatch(JSON.stringify(refused), /--approve/u, "an agent is not told how to say yes itself");
  assert.deepEqual(runs(), []);
  await close();
});
