// The program of the scripted harness: one prompt of an agent, played from the tape in a fixture's `script.json`, where
// `agents` is keyed by the child key (`node#0`, `node`, `*`) and `node_timeout` is the wall in seconds.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerFence } from "../../../core/src/engine/answer.ts";

// Written with writeSync, not buffered: a child killed while it sleeps must already have its words on disk, which is
// what the engine's harvest on death reads.
const say = (row) => { writeSync(1, `${JSON.stringify(row)}\n`); };
const die = (why, code = 1) => { writeSync(2, `${why}\n`); process.exit(code); };

const argv = process.argv.slice(2);
const key = argv[0] ?? "";
const flag = (name) => { const at = argv.indexOf(name); return at < 0 ? undefined : argv[at + 1]; };
const provider = flag("--provider") ?? "scripted";
const model = flag("--model") ?? "wof";

const tapeFile = process.env.WEEF_SCRIPTED;
if (tapeFile === undefined) die("scripted: WEEF_SCRIPTED names no tape");
let document;
try { document = JSON.parse(readFileSync(tapeFile, "utf8")); } catch (cause) { die(`scripted: ${tapeFile} cannot be read: ${cause.message}`); }
const agents = document !== null && typeof document === "object" && document.agents !== null && typeof document.agents === "object" && !Array.isArray(document.agents) ? document.agents : {};
const wallS = typeof document.node_timeout === "number" ? document.node_timeout : 30;

/** The child key of a host child is `node#index`; the tape names an item `node#index`, a single agent `node` (its
 *  index 0), a batch `node.index`, or the run-wide default `*`. The revision suffix `@n` is not part of the name. */
function entryOf(name) {
  const base = name.replace(/@\d+$/u, "");
  const names = [base];
  const hash = /^(.*)#(\d+)$/u.exec(base);
  if (hash !== null) {
    names.push(hash[1]);
    const dot = /^(.*)\.(\d+)$/u.exec(hash[1]);
    if (dot !== null) names.push(`${dot[1]}.${dot[2]}#0`, dot[1]);
  }
  names.push("*");
  for (const one of names) if (agents[one] !== undefined) return agents[one];
  die(`scripted: no entry for '${base}' (the tape names ${Object.keys(agents).join(",") || "nothing"})`);
}

const quote = (text) => `'${text.replaceAll("'", `'"'"'`)}'`;

/** The shell the tool rounds run under: bash where there is one. */
const SHELL = existsSync("/bin/bash")
  ? "/bin/bash"
  : (process.env.PATH ?? "").split(":").map((dir) => (dir === "" ? undefined : join(dir, "bash"))).find((one) => one !== undefined && existsSync(one)) ?? "/bin/sh";

/** Waits in place until the path exists, as faux holds the served round open on its hold_until_file. */
function waitForFile(path) {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(path)) Atomics.wait(cell, 0, 0, 20);
}

/** The one staging arm this entry asks for, in the order the opening round pays for them: answer_json, files, tool. */
function stagedArm(entry) {
  if (entry.answer_json !== undefined) {
    const target = quote("answer.json");
    const bytes = String(entry.answer_json);
    // `touch -t` takes local time on both GNU and BSD, so the time is made in UTC for both.
    const at = new Date(Number(entry.answer_json_mtime) * 1000);
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = `${String(at.getUTCFullYear())}${pad(at.getUTCMonth() + 1)}${pad(at.getUTCDate())}${pad(at.getUTCHours())}${pad(at.getUTCMinutes())}.${pad(at.getUTCSeconds())}`;
    return {
      key: "answer_json",
      command: `printf %s ${quote(bytes)} > ${target}`
        + (entry.answer_json_mtime === undefined ? "" : `; TZ=UTC0 touch -t ${quote(stamp)} ${target}`),
    };
  }
  if (entry.files !== undefined) {
    return {
      key: "files",
      command: Object.entries(entry.files).sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, content]) => {
        const target = quote(`../../${path}`);
        return `mkdir -p "$(dirname ${target})" && printf %s ${quote(`${String(content)}\n`)} > ${target}`;
      }).join("; "),
    };
  }
  if (entry.tool !== undefined) return { key: "tool", command: String(entry.tool) };
  return undefined;
}

function faultOf(entry) {
  if (entry.spend_tokens !== undefined) {
    if (!Number.isInteger(entry.spend_tokens) || entry.spend_tokens < 0) return `spend_tokens ${String(entry.spend_tokens)} is not a non-negative integer`;
    if (entry.reply !== undefined) return "spend_tokens stamps its marker into the opening reply, and a reply value must stay exactly as the tape wrote it";
  }
  const named = [];
  if (entry.answer_json !== undefined) named.push("answer_json");
  if (entry.files !== undefined) named.push("files");
  if (entry.tool !== undefined) named.push("tool");
  return named.length < 2 ? undefined : `stages bytes ${String(named.length)} ways (${named.join(", ")}) and a child has one opening round: name one of them`;
}

const replyOf = (entry) => entry.reply ?? (entry.answer === undefined ? undefined : answerFence(entry.answer));

/** The pause as a command, cut so that a suite stays quick: one meant to outlive the wall is stretched past it. */
function sleepCommand(seconds) {
  const pause = seconds > wallS ? Math.max(seconds, wallS + 0.5) : seconds;
  return `sleep ${String(Math.min(pause, wallS + 3))}`;
}

/** One model turn of the opening round, before the child has handed any tool result back. */
function openingRound(entry) {
  const answer = replyOf(entry);
  if (entry.sleep_before !== undefined && entry.sleep_before > 0) return { call: "tool", command: sleepCommand(entry.sleep_before) };
  if (answer !== undefined && entry.sleep_after !== undefined && entry.sleep_after > wallS) {
    return { text: answer, call: "tool", command: sleepCommand(entry.sleep_after) };
  }
  const staged = stagedArm(entry);
  if (staged !== undefined) return { call: "tool", command: staged.command };
  if (answer !== undefined && entry.exit !== undefined) return { text: answer, call: "death" };
  if (answer !== undefined) return { text: answer };
  if (entry.exit !== undefined) return { call: "death" };
  die(`scripted: no mapping for ${JSON.stringify(entry)}`);
}

/** One model turn after a tool result is in the conversation: only prose, or the death the tape declared. */
function servedRound(entry, state) {
  const said = replyOf(entry);
  const staged = stagedArm(entry);
  if (staged?.key === "answer_json") {
    if ((entry.exit ?? 0) !== 0) return { call: "death" };
    if (said !== undefined) return { text: said };
  }
  if (staged?.key === "files" && said !== undefined && !state.cleanResult) return { call: "tool", command: staged.command };
  if ((entry.exit ?? 0) !== 0 && (entry.files !== undefined || entry.tool !== undefined || state.paused)) {
    return said === undefined ? { call: "death" } : { text: said, call: "death" };
  }
  if (said !== undefined && (entry.tool !== undefined || entry.files !== undefined || state.paused)) return { text: said };
  return { text: "That is all." };
}

// The conversation outlives one prompt: a later prompt of the same key goes into its session, and what it already
// handed back decides whether its next round opens or serves.
const session = (flag("--session") ?? `s-${randomBytes(8).toString("hex")}`).replace(/[^\w.-]/gu, "_");
say({ type: "session", id: session });
const stateRoot = join(process.env.WEEF_HOME ?? tmpdir(), ".scripted");
const stateFile = join(stateRoot, `${session}.json`);
const readState = () => {
  try {
    const held = JSON.parse(readFileSync(stateFile, "utf8"));
    return { toolResult: held.toolResult === true, cleanResult: held.cleanResult === true, paused: held.paused === true };
  } catch { return { toolResult: false, cleanResult: false, paused: false }; }
};
const state = readState();
const saveState = () => { mkdirSync(stateRoot, { recursive: true }); writeFileSync(stateFile, JSON.stringify(state)); };

const entry = entryOf(key);
const fault = faultOf(entry);
if (fault !== undefined) die(`scripted: '${key}': ${fault}`);
const spend = entry.spend_tokens;

const emit = (message) => {
  const row = { type: "reply", tokens: message.spend ?? 0, provider, model };
  if (message.text !== undefined) row.text = message.text;
  if (message.call !== undefined) row.call = message.call;
  if (message.answered === false) row.answered = false;
  if (message.spend !== undefined) row.spend = message.spend;
  say(row);
};

const maxTurns = Number(flag("--max-turns") ?? 64);
for (let turn = 0; turn < maxTurns; turn += 1) {
  const opening = !state.toolResult;
  if (!opening && entry.hold_until_file !== undefined) waitForFile(String(entry.hold_until_file));
  const message = entry.error !== undefined
    ? { text: String(entry.error), answered: false, ...(spend === undefined ? {} : { spend }) }
    : opening ? openingRound(entry) : servedRound(entry, state);
  if (entry.error === undefined && opening && spend !== undefined) message.spend = spend;
  emit(message);
  if (entry.error !== undefined) { say({ type: "end", error: String(entry.error) }); process.exit(0); }
  if (message.call === undefined) { say({ type: "end" }); process.exit(0); }
  if (message.call === "death") {
    // The death command's words are the tool result, as the bash tool of a server keeps them: a child's own stderr
    // stays empty, and the engine's capture of its death is what it printed, once.
    say({ type: "result", text: `${String(entry.stderr ?? "")}\n`, answered: false });
    // Its death is a call too, and a harness at its limit asks for no reply to that one.
    if (turn + 1 === maxTurns) break;
    process.exit(typeof entry.exit === "number" ? entry.exit : 1);
  }
  const ran = spawnSync(SHELL, ["-c", message.command], { encoding: "utf8" });
  const ok = ran.status === 0;
  state.toolResult = true;
  if (ok) state.cleanResult = true;
  if (/^sleep [\d.]+$/u.test(message.command)) state.paused = true;
  saveState();
  say({ type: "result", text: `${ran.stdout ?? ""}${ran.stderr ?? ""}`, answered: ok });
}
say({ type: "end", turns: maxTurns });
process.exit(1);
