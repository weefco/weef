// The adapter by the laws of the host, on what a real `hermes chat` printed (`recorded/`).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { adapterLaws, type CommandLines, type Recorded } from "@weefco/weef/laws";
import hermes from "../src/index.ts";

const printed = (name: string): Pick<Recorded, "name" | "stdout" | "stderr"> => {
  const [stdout = "", stderr = ""] = ["stdout", "stderr"].map((kind) => readFileSync(join(import.meta.dirname, "recorded", `${name}.${kind}`), "utf8"));
  return { name, stdout, stderr };
};
const TALK = "local-5b4f74fcfcb193a8a7018f5dd650a27acf7c6cd009a0a1294262e4e357a1ce30";
const RECORDED: readonly Recorded[] = [
  { ...printed("tool"), session: TALK, says: "pear", end: "complete", replies: 2, results: 1, used: { input: 15777, all: 31563 } },
  { ...printed("resumed"), session: TALK, says: "pear", end: "complete", replies: 1, results: 0, used: { input: 15795, all: 47362 } },
  { ...printed("no-tools"), says: "ok", end: "complete", replies: 1, results: 0, used: { input: 2208, all: 2258 } },
  { ...printed("bad-model"), end: { kind: "model-error", cause: 400 }, replies: 0, results: 0 },
  { ...printed("turn-limit"), end: { kind: "turn-limit" }, replies: 2, results: 1 },
];
const line = (...asked: readonly string[]): readonly string[] => ["hermes", "chat", "--query-file", "/round/prompt.txt", "--format", "stream-json", ...asked];

// By `hermes chat --help`. A session keeps what it was made with, and Hermes refuses a resume that names any of it again.
const COMMAND_LINES: CommandLines = {
  model: line("-m", "some-model"),
  provider: line("-m", "some-model", "--provider", "some-provider"),
  profile: ["hermes", "-p", "ops", ...line().slice(1)],
  // The plugin holds an agent to it, and the agent is told.
  readOnly: line(),
  // A list of toolsets with none in it.
  singleCall: line("-t", ","),
  off: line("--reasoning", "none"),
  minimal: line("--reasoning", "minimal"),
  low: line("--reasoning", "low"),
  medium: line("--reasoning", "medium"),
  high: line("--reasoning", "high"),
  xhigh: line("--reasoning", "xhigh"),
  max: line("--reasoning", "max"),
  together: line("--resume", "session-0001", "--added-by-owner"),
};

for (const { law, holds } of adapterLaws(hermes, RECORDED, COMMAND_LINES)) test(`Hermes: ${law}`, holds);

test("what Hermes writes to stderr in every round is no complaint, and what it dies of is", () => {
  for (const { name, stdout, stderr = "" } of RECORDED) assert.equal(hermes.hear({ stdout, stderr }).complaint?.trim(), "", name);
  const { stderr = "" } = printed("tool");
  assert.equal(hermes.hear({ stdout: "", stderr: `${stderr}Traceback: no disk\n` }).complaint?.trim(), "Traceback: no disk");
});

test("what goes into the cache is new input and what comes out of it is not, by the last line of a round and by the books", () => {
  const tokens = { input: 600, output: 10, cache_read: 300, cache_write: 200 };
  const used = { input: 300, all: 610 };
  assert.deepEqual(hermes.hear({ stdout: JSON.stringify({ type: "result", session_id: "s", exit_code: 0, text: "ok", tokens }), stderr: "" }).total, used);
  const home = mkdtempSync(join(tmpdir(), "weef-books-"));
  const books = new DatabaseSync(join(home, "state.db"));
  // Here `input_tokens` are those that have nothing to do with the cache.
  books.exec("CREATE TABLE sessions (id TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER); INSERT INTO sessions VALUES ('s', 100, 10, 300, 200)");
  books.close();
  assert.deepEqual({ ...hermes.used?.({ id: "s", home }) }, used);
});
