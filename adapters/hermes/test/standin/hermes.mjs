#!/usr/bin/env bun
// A `hermes` that plays a script instead of asking a model: WEEF_STANDIN names `{agents: {<child key, node id or *>: entry}}`,
// with `runs: {<run id>: <name>}` to prefix entries per run, and an entry carries `answer`/`reply`, `files`, `sleep_before`,
// `waits_for`, `sleep_after`/`holds`, `error` (after the tool round when it has one), `then_error` after what it waited for, `crash` when the
// gateway dies in the middle of the turn, `exit`/`stderr`, `spend_tokens` and `cached_tokens`.
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

// `hermes gateway attach --json`: where the stand-in gateway of the test is, with a ticket that is good for one connection.
if (process.argv[2] === "gateway") {
  const file = `${process.env.WEEF_STANDIN}.gateway`;
  if (!existsSync(file)) {
    process.stdout.write(`${JSON.stringify({ state: "absent", reason_code: null, endpoint: null, message: "gateway absent: not ready" })}\n`);
    process.exit(5);
  }
  const { home, url, protocol, ticket } = JSON.parse(readFileSync(file, "utf8"));
  if (home !== process.env.HERMES_HOME) {
    process.stdout.write(`${JSON.stringify({ state: "inaccessible", reason_code: "profile_mismatch", endpoint: null, message: "gateway inaccessible: profile_mismatch" })}\n`);
    process.exit(4);
  }
  const fresh = randomBytes(16).toString("hex");
  process.stdout.write(`${JSON.stringify({ state: "ready", url, protocol, protocols: [protocol, ticket + fresh], ticket: fresh })}\n`);
  process.exit(0);
}

const argv = process.argv.slice(2);
// Every call, so that a test can say which questions the adapter asked of it.
if (process.env.WEEF_STANDIN !== undefined) {
  appendFileSync(`${process.env.WEEF_STANDIN}.argv`, `${JSON.stringify({ argv, home: process.env.HERMES_HOME ?? "" })}\n`);
}
const profile = argv[0] === "-p" ? argv.splice(0, 2)[1] : undefined;
// With `unreadable` in the script it is a home whose config Hermes cannot read: it answers no command and starts no chat.
if (process.env.WEEF_STANDIN !== undefined && JSON.parse(readFileSync(process.env.WEEF_STANDIN, "utf8")).unreadable === true) {
  process.stderr.write("hermes: error: the config of this home cannot be read\n");
  process.exit(1);
}
// `config get <key> --json`, from the `config` of the script or its `profiles`: a key it lacks is what Hermes makes of one that is not set.
if (argv[0] === "config") {
  const { config: own = {}, profiles = {} } = JSON.parse(readFileSync(process.env.WEEF_STANDIN, "utf8"));
  const config = profiles[profile] ?? own;
  if (argv[2] in config) process.stdout.write(`${JSON.stringify(config[argv[2]])}\n`);
  process.exit(argv[2] in config ? 0 : 1);
}
// `weef-plugin [name]...`, the command that the plugin registers where it is loaded: which of those names this Hermes
// does not know, the providers its config has, and `fences` whether the plugin keeps a `read_only` step to reads.
// `providers` in the script is what it knows and `fences` whether it fences (each a value, or one per profile with "" for
// the home); where neither covers the profile, that Hermes has no such command, as one without the plugin has. A plugin
// that answers but does not fence says `fences: false`, and `commandExit` makes the command fail after printing its answer.
if (argv[0] === "weef-plugin") {
  const { providers, fences, commandExit, profiles = {}, config: own = {} } = JSON.parse(readFileSync(process.env.WEEF_STANDIN, "utf8"));
  const of = (value) => (Array.isArray(value) || typeof value === "boolean" ? value : value?.[profile ?? ""]);
  const known = of(providers);
  const keeps = of(fences);
  if (!Array.isArray(known) && typeof keeps !== "boolean") {
    process.stderr.write("hermes: error: no such command 'weef-plugin'\n");
    process.exit(2);
  }
  const has = Object.keys((profiles[profile] ?? own).providers ?? {}).sort();
  const lower = new Set((Array.isArray(known) ? known : []).map((name) => String(name).toLowerCase()));
  const unknown = argv.slice(1).filter((name) => !lower.has(name.toLowerCase()));
  process.stdout.write(`${JSON.stringify({ unknown, has, ...(typeof keeps === "boolean" ? { fences: keeps } : {}) })}\n`);
  process.exit(typeof commandExit === "number" ? commandExit : 0);
}
// `sessions discard <id> --yes`: the turn that the session lost in a crash is acknowledged. With `discard` in the script it "fails" or "hangs".
if (argv[0] === "sessions") {
  const { discard } = JSON.parse(readFileSync(process.env.WEEF_STANDIN, "utf8"));
  if (discard === "fails") {
    process.stderr.write("Error: unknown_execution\n");
    process.exit(1);
  }
  if (discard === "hangs") await sleep(900_000);
  const file = join(`${process.env.WEEF_STANDIN}.sessions`, argv[2]);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), lost: false }));
  process.exit(0);
}
// With `titles` in the script it is a Hermes that takes `--display-title`.
const { titles } = JSON.parse(readFileSync(process.env.WEEF_STANDIN, "utf8"));
if (argv.includes("--help")) {
  process.stdout.write(`usage: hermes chat [-h] [-m MODEL] [-t TOOLSETS]${titles ? " [--display-title TITLE]" : ""}\n`);
  process.exit(0);
}
const { values: flags } = parseArgs({
  args: argv.slice(1),
  options: Object.fromEntries(["query-file", "format", "model", "provider", "reasoning", "max-turns", "resume", "toolsets", ...(titles ? ["display-title"] : [])].map((name) => [name, { type: "string", ...({ model: { short: "m" }, toolsets: { short: "t" } })[name] }])),
});
const prompt = readFileSync(flags["query-file"], "utf8");
const id = decodeURIComponent(basename(dirname(flags["query-file"])));
const key = id.slice(0, id.lastIndexOf("/"));
const script = process.env.WEEF_STANDIN;
const run = basename(resolve(dirname(flags["query-file"]), "../.."));
let { agents, runs } = JSON.parse(readFileSync(script, "utf8"));
for (let tries = 0; runs !== undefined && runs[run] === undefined && tries < 200; tries += 1) {
  await sleep(50);
  ({ agents, runs } = JSON.parse(readFileSync(script, "utf8")));
}
const sessions = `${script}.sessions`;
mkdirSync(sessions, { recursive: true });

const emit = (line) => process.stdout.write(`${JSON.stringify({ ...line, timestamp: Date.now() })}\n`);
const started = Date.now();
// A test that failed lets nobody go.
setTimeout(() => process.exit(70), 900_000).unref();
let session = "";
let known = {};
const end = (code, { text = "", error } = {}) => {
  const { input = 0, cached = 0 } = known;
  emit({ type: "result", session_id: session, exit_code: code, text, tokens: { input: input + cached, output: 0, total: input + cached, cache_read: cached, cache_write: 0 }, duration_ms: Date.now() - started, ...(error ? { error } : {}) });
  process.exit(code);
};

emit({ type: "system", subtype: "init", model: flags.model ?? "", session_id: "" });
if (flags.resume !== undefined && !existsSync(join(sessions, flags.resume))) end(1, { error: `No session found matching '${flags.resume}'.` });
if (flags.resume !== undefined && (flags.model ?? flags["max-turns"]) !== undefined) end(2, { error: "Resume retains gateway session policy; creation overrides are unsupported on resume." });
session = flags.resume ?? `local-${createHash("sha256").update(`${String(process.pid)}-${String(started)}`).digest("hex")}`;
known = flags.resume === undefined ? { prompts: [], input: 0, cached: 0, maxTurns: flags["max-turns"], flags } : JSON.parse(readFileSync(join(sessions, session), "utf8"));
process.stderr.write(`Session: ${session}\n`);
if (known.lost) end(3, { error: `Your message was not sent. To continue, run \`hermes sessions discard ${session} --yes\`, or resume this session in an interactive chat and /discard the paused turn there; then send it again.` });

known.prompts.push(prompt);
Object.assign(known, { pid: process.pid, sinceMs: started });
const step = key.replace(/#\d+(@\d+)?$/u, "");
const item = key.replace(/@\d+$/u, "");
const names = [key, ...(runs === undefined ? [] : [item]), step, "*"];
const named = [...(runs === undefined ? [] : names.map((name) => `${runs[run]}/${name}`)), ...names].find((name) => agents[name] !== undefined);
const played = agents[named] ?? {};
// A list goes by how often its agent was asked, in whatever session. With `runs` in the script every life of a step counts, and else each by itself.
const asked = existsSync(`${script}.log`) ? readFileSync(`${script}.log`, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line)).filter((one) => one.run === run) : [];
const nth = 1 + asked.filter((one) => runs === undefined ? one.key === key : one.key.replace(/@\d+$/u, "") === item).length;
const entry = Array.isArray(played) ? played[Math.min(nth, played.length) - 1] : played;
known.input += entry.spend_tokens ?? 0;
known.cached += entry.cached_tokens ?? 0;
if (entry.spend_tokens !== undefined) {
  const db = new DatabaseSync(join(process.env.HERMES_HOME, ...(profile === undefined ? [] : ["profiles", profile]), "state.db"), { timeout: 5000 });
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0, cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0)");
  db.prepare("INSERT INTO sessions (id, input_tokens, cache_read_tokens) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET input_tokens = excluded.input_tokens, cache_read_tokens = excluded.cache_read_tokens").run(session, known.input, known.cached);
  db.close();
}
writeFileSync(join(sessions, session), JSON.stringify(known));
appendFileSync(`${script}.log`, `${JSON.stringify({ id, run, key, session, resumed: flags.resume !== undefined, pid: process.pid, ...(profile === undefined ? {} : { profile }) })}\n`);
const runDir = resolve(process.cwd(), "../..");
for (const [path, text] of Object.entries(entry.files ?? {})) {
  mkdirSync(dirname(join(runDir, path)), { recursive: true });
  writeFileSync(join(runDir, path), `${text}\n`);
}
if (entry.crash) {
  emit({ type: "tool_use", name: "terminal", tool_call_id: "1", input: { command: "sleep 60" } });
  writeFileSync(join(sessions, session), JSON.stringify({ ...known, lost: true }));
  end(1, { error: "Gateway disconnected; turn outcome is unknown. Resume the printed session ID to check whether it completed or was interrupted; do not resend the work." });
}
if ((entry.sleep_before ?? entry.waits_for) !== undefined) {
  emit({ type: "tool_use", name: "terminal", tool_call_id: "1", input: { command: entry.waits_for === undefined ? `sleep ${String(entry.sleep_before)}` : `wait for ${entry.waits_for}` } });
  if (entry.sleep_before !== undefined) await sleep(entry.sleep_before * 1000);
  while (entry.waits_for !== undefined && !existsSync(join(dirname(script), entry.waits_for))) await sleep(20);
  emit({ type: "tool_result", name: "terminal", tool_call_id: "1", output: '{"output": "", "exit_code": 0}', duration_ms: 0, is_error: false });
  if (Number(known.maxTurns) <= 1) end(1, { text: "I ran out of turns." });
  if (entry.then_error !== undefined) end(1, { error: entry.then_error });
}
if (entry.error !== undefined) end(1, { text: `The model provider failed: ${entry.error}`, error: entry.error });
const text = entry.reply ?? (entry.answer === undefined ? "" : `\`\`\`json\n${JSON.stringify(entry.answer)}\n\`\`\`\n`);
for (const delta of text.match(/[\s\S]{1,8}/gu) ?? []) emit({ type: "text", text: delta });
if (entry.holds) setInterval(() => {}, 1 << 30);
else {
  if (entry.sleep_after !== undefined) await sleep(entry.sleep_after * 1000);
  if (entry.stderr !== undefined) process.stderr.write(`${entry.stderr}\n`);
  if (entry.exit) process.exit(entry.exit);
  end(0, { text: text.trim() });
}
