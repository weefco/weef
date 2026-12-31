// Judge every graph of proof/wofs on a harness of your choice:
//
//   bun run proof -- --on <harness> [--model <provider/id>] [--only a,b] [--list] [--keep] [--concurrency K] [--out file]
//
// Exit codes: 0 every law held; 1 weef broke a law; 3 inconclusive; 2 the suite refused the invocation.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as Effect from "effect/Effect";
import { trace } from "@weefco/weef-core";
import type { JsonObject, JsonValue } from "../packages/core/src/grammar/types.ts";
import { isJsonObject } from "../packages/core/src/json.ts";
import type { Adapter, Heard, Turn } from "weef";
import { watchRuns } from "weef/watch";
import { readConfig } from "../packages/host/src/config.ts";
import { harnessOf } from "../packages/host/src/harnesses.ts";
import { bareEnv } from "../packages/host/test/support/env.ts";
import type { Attempt, Child, Evidence, FileFact, NodeEvidence, Reply, Suite, Verdict } from "./evidence.ts";
import { portable } from "./report.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const WOFS = join(HERE, "wofs");
const PREDICATES = join(HERE, "predicates");
/** The `weef` command: the bin of the host package. */
const WEEF_CLI = join(HERE, "..", "packages", "host", "src", "cli.ts");
/** The harness the repository ships for its own tests, and where its adapter lives. */
const SCRIPTED_MODULE = join(HERE, "..", "packages", "host", "test", "support", "scripted-adapter.ts");
const BUDGET_MS = 15 * 60_000;
const MAX_CONCURRENCY = 8;

class Refusal extends Error {}
class CouldNotPlay extends Error {}

/** How one WOF is played: which harness, which model it is handed, and the adapter that hears it. */
export type Play = {
  readonly harness: string;
  readonly model?: string;
  /** The adapter whose `hear` reads each round's output. */
  readonly adapter: Adapter;
  /** What the fresh home's config says about this harness; absent for one the host finds installed. */
  readonly entry?: { readonly module: string; readonly args?: readonly string[] };
  /** Extra environment for the run alone, such as a scripted harness's tape. */
  readonly env?: Readonly<Record<string, string>>;
  /** The graph to run in place of the WOF's file, for a test that shortens its waits. */
  readonly graph?: JsonObject;
};

type Ran = { readonly code: number; readonly out: string; readonly err: string; readonly killed: boolean };

function ran(args: readonly string[], env: NodeJS.ProcessEnv, cwd: string, timeoutMs = 120_000): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [WEEF_CLI, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs, killSignal: "SIGKILL" });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => { out += text; });
    child.stderr.setEncoding("utf8").on("data", (text: string) => { err += text; });
    child.once("error", (cause) => { resolve({ code: -1, out, err: `${err}${cause.message}`, killed: false }); });
    child.once("close", (code, signal) => { resolve({ code: code ?? -1, out, err, killed: signal !== null }); });
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/** The adapter of a harness the host knows: one installed beside it, or one its config names with its args. */
async function discovered(harness: string): Promise<{ readonly adapter: Adapter; readonly entry?: { readonly module: string; readonly args?: readonly string[] } }> {
  if (harness === "scripted") {
    const loaded = await import(pathToFileURL(SCRIPTED_MODULE).href) as { readonly default: Adapter };
    return { adapter: loaded.default, entry: { module: SCRIPTED_MODULE } };
  }
  try {
    const config = await Effect.runPromise(readConfig);
    const found = await Effect.runPromise(harnessOf(harness));
    const said = config.harnesses[harness];
    return {
      adapter: found.adapter,
      ...(said === undefined ? {} : { entry: { module: said.module, ...(said.args === undefined ? {} : { args: [...said.args] }) } }),
    };
  } catch (cause) {
    throw new Refusal(cause instanceof Error ? cause.message : String(cause));
  }
}

/** Writes the home of one WOF: its config names the harness when it is not installed beside the host, and no seat is shared. */
function homeOf(dir: string, play: Play): string {
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const harnesses = play.entry === undefined ? {} : {
    [play.harness]: { module: play.entry.module, ...(play.entry.args === undefined ? {} : { args: [...play.entry.args] }) },
  };
  writeFileSync(join(home, "config.json"), JSON.stringify({ harnesses, seats: 0 }));
  return home;
}

/** A JSON document the command printed, or nothing when it printed none. */
function jsonOut(out: string): Record<string, unknown> {
  try {
    const had = JSON.parse(out) as unknown;
    return isJsonObject(had as JsonValue) ? had as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** Plays one WOF as a run of the `weef` command and reads what it left into Evidence. */
export async function driveWof(name: string, suite: Suite, play: Play): Promise<Evidence> {
  const started = Date.now();
  const wof = play.graph ?? JSON.parse(readFileSync(join(WOFS, `${name}.json`), "utf8")) as JsonObject;
  const dir = mkdtempSync(join(tmpdir(), `weef-proof-${name}-`));
  created.push(dir);
  const wofPath = join(dir, "graph.json");
  writeFileSync(wofPath, JSON.stringify(wof));
  const home = homeOf(dir, play);
  const env: NodeJS.ProcessEnv = { ...bareEnv(), WEEF_HOME: home, ...play.env };
  const weef = (args: readonly string[]): Promise<Ran> => ran(args, env, dir);
  const refused = (said: { readonly refusal: string }): Evidence => ({
    wof: String(wof["name"] ?? name), graph: wof, storePath: join(dir, "no-run", "run.sqlite"), runId: "", workRoot: home,
    runDir: join(dir, "no-run", "run"), trace: { verdict: "refused", runner_exit: said.refusal, nodes: {}, skipped: [], events_order: [] }, keepsMaxTurns: play.adapter.keepsMaxTurns,
    records: {}, nodes: {}, children: {}, bindings: { ...(suite.bindings ?? {}) }, gateAnswers: { ...(suite.answers ?? {}) },
    wallMs: Date.now() - started, finished: true, refusal: said.refusal, judgedAt: new Date().toISOString(),
  });
  const bindings = suite.bindings ?? {};
  const base = ["run", wofPath, "--on", play.harness, ...(play.model === undefined ? [] : ["--model", play.model]),
    ...(Object.keys(bindings).length === 0 ? [] : ["--values", JSON.stringify(bindings)])];
  let launched = await weef(base);
  // The door refuses a graph with commands until each is approved by id; the runner approves the ones the WOF declares.
  if (launched.code === 2) {
    const no = jsonOut(launched.out)["refused"] as { errorType?: unknown; commands?: { approve?: unknown }[] } | undefined;
    const ids = (no?.commands ?? []).map((one) => String(one.approve));
    if (no?.errorType === "exec_approval_required" && ids.length > 0) launched = await weef([...base, "--approve", ids.join(",")]);
  }
  const said = jsonOut(launched.out);
  if (launched.killed || (launched.code !== 0 && Object.keys(said).length === 0)) {
    throw new CouldNotPlay(`the weef run command gave no answer (exit ${String(launched.code)}${launched.killed ? ", killed" : ""}): ${(launched.err || launched.out).trim().slice(0, 200)}`);
  }
  if (launched.code !== 0 || typeof said["run"] !== "string") {
    const why = said["refused"] === undefined
      ? `the weef command refused the run: exit ${String(launched.code)} ${launched.out.trim().slice(0, 300)}${launched.err.trim().slice(0, 300)}`
      : `the door refused the graph: ${JSON.stringify(said["refused"])}`;
    return refused({ refusal: why });
  }
  const runId = String(said["run"]);
  const inBudget = (): boolean => Date.now() - started <= BUDGET_MS;
  const answers = new Map(Object.entries(suite.answers ?? {}));
  const answered = new Set<string>();
  const wait = async (): Promise<Record<string, unknown>> => {
    const left = Math.max(1000, BUDGET_MS - (Date.now() - started));
    const pieceS = Math.max(1, Math.min(60, Math.ceil(left / 1000)));
    const piece = await ran(["wait", runId, "--timeout", String(pieceS)], env, dir, pieceS * 1000 + 20_000);
    const brief = jsonOut(piece.out);
    if (piece.killed || typeof brief["status"] !== "string") {
      throw new CouldNotPlay(`the weef wait command gave no brief (exit ${String(piece.code)}${piece.killed ? ", killed" : ""}): ${(piece.err || piece.out).trim().slice(0, 200)}`);
    }
    return brief;
  };
  // An open question makes a run `held` also while another step is at work, and such a run is not parked yet.
  const atWork = (of: Record<string, unknown>): boolean => {
    const status = String(of["status"] ?? "");
    return status === "running" || status === "interrupted"
      || Object.values((of["steps"] ?? {}) as Record<string, { readonly state?: string }>).some((step) => step.state === "running");
  };
  let brief: Record<string, unknown> = {};
  do {
    brief = await wait();
    const now = String(brief["status"] ?? "");
    if (now === "held") {
      const questions = Array.isArray(brief["questions"]) ? brief["questions"] as Record<string, unknown>[] : [];
      const gate = questions.find((one) => answers.has(String(one["gate"])) && !answered.has(String(one["gate"])));
      if (gate !== undefined) {
        const id = String(gate["gate"]);
        const delivered = answers.get(id) ?? "";
        answered.add(id);
        await weef(["release", runId, id, delivered]);
        continue;
      }
      // A hold with a default opens by itself once its time is up, however late the driver comes to it. One without goes on asking, and
      // a run that has nothing else is parked.
      const due = questions.flatMap(({ dueAtMs: at, default: byItself }) =>
        typeof at === "number" && (byItself !== undefined || at + 250 > Date.now()) ? [at] : []);
      if (due.length > 0) {
        await sleep(Math.max(100, Math.min(...due) - Date.now() + 100));
        continue;
      }
    }
    if (!atWork(brief)) break;
    await sleep(500);
  } while (inBudget());
  // Come back after the proof's wait and wait again; two identical views in a row mean nothing is pending.
  let same = 0;
  let last = JSON.stringify(brief);
  for (let rounds = 0; rounds < 6 && String(brief["status"] ?? "") === "held"
    && suite.redriveAfterMs !== undefined && inBudget(); rounds++) {
    await sleep(suite.redriveAfterMs);
    do brief = await wait(); while (atWork(brief) && inBudget() && (await sleep(500), true));
    const view = JSON.stringify(brief);
    if (view === last) {
      same += 1;
      if (same >= 2) break;
    } else {
      same = 0;
      last = view;
    }
  }
  const status = String(brief["status"] ?? "");
  if (atWork(brief)) {
    throw new CouldNotPlay(`the run was still at work after ${String(BUDGET_MS)} ms`);
  }
  const finished = status !== "running" && status !== "held" && status !== "interrupted" && status !== "";
  // The run folder stays on disk while the laws read it; `discardRuns` removes it later.
  if (process.env["WEEF_PROOF_KEEP"] !== undefined) process.stdout.write(`kept ${dir}\n`);
  return readEvidence({ wof, name, suite, play, home, runId, dir, started, finished, answers, env });
}

/** The run folders this process started; discarded together when the suite lets go of them. */
const created: string[] = [];
export function discardRuns(): void {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** Reads the trace and every byte and record the run left, into one Evidence. */
async function readEvidence(o: {
  readonly wof: JsonObject; readonly name: string; readonly suite: Suite; readonly play: Play; readonly home: string;
  readonly runId: string; readonly dir: string; readonly started: number; readonly finished: boolean;
  readonly answers: ReadonlyMap<string, string>; readonly env: NodeJS.ProcessEnv;
}): Promise<Evidence> {
  const runFolder = join(o.home, "runs", o.runId);
  const runDir = join(runFolder, "run");
  let times: Readonly<Record<string, { readonly startedAtMs?: number; readonly endedAtMs?: number }>> = {};
  const held = await withHome(o.home, () => {
    const kept = watchRuns().look(o.runId)?.read();
    if (kept === undefined) return undefined;
    times = kept.document.times;
    return trace(kept.document) as unknown as JsonObject | null;
  });
  const records: Record<string, JsonObject> = {};
  const nodesDir = join(runDir, "nodes");
  for (const file of existsSync(nodesDir) ? readdirSync(nodesDir) : []) {
    if (!file.endsWith(".json")) continue;
    const had = JSON.parse(readFileSync(join(nodesDir, file), "utf8")) as unknown;
    if (isJsonObject(had as JsonValue)) records[file.slice(0, -5)] = had as JsonObject;
  }
  const nodes: Record<string, NodeEvidence> = {};
  const work = join(runDir, "work");
  for (const entry of existsSync(work) ? readdirSync(work) : []) {
    const full = join(work, entry);
    if (!statSync(full).isDirectory()) continue;
    const files: FileFact[] = [];
    collectFiles(full, full, files);
    nodes[entry] = { dir: full, files };
  }
  const atRun = looseFiles(runDir);
  if (atRun.length > 0) nodes[""] = { dir: runDir, files: atRun };
  const atHome = looseFiles(o.home);
  if (atHome.length > 0) nodes[".."] = { dir: o.home, files: atHome };
  const children = childrenOf({
    graph: o.wof, rounds: join(runFolder, "rounds"), adapter: o.play.adapter, times, ...(o.finished ? {} : { open: true }),
  });
  return {
    wof: String(o.wof["name"] ?? o.name), graph: o.wof, storePath: join(runFolder, "run.sqlite"), runId: o.runId,
    workRoot: o.home, runDir, trace: held ?? { verdict: "pending", runner_exit: "no trace while the run is at work", nodes: {}, skipped: [], events_order: [] },
    records, nodes, children, keepsMaxTurns: o.play.adapter.keepsMaxTurns, bindings: { ...(o.suite.bindings ?? {}) },
    gateAnswers: Object.fromEntries(o.answers), wallMs: Date.now() - o.started, finished: o.finished, judgedAt: new Date().toISOString(),
  };
}

/** The watch reads WEEF_HOME from the process, so the read of the store takes the process to itself for as long as it reads. */
let reading: Promise<void> = Promise.resolve();
async function withHome<T>(home: string, read: () => T): Promise<T> {
  const before = process.env["WEEF_HOME"];
  const turn = reading.then(async () => {
    process.env["WEEF_HOME"] = home;
    try {
      return read();
    } finally {
      if (before === undefined) delete process.env["WEEF_HOME"];
      else process.env["WEEF_HOME"] = before;
    }
  });
  reading = turn.then(() => undefined, () => undefined);
  return turn;
}

/** Each child's rounds, as the run folder holds them and the adapter hears their output. */
function childrenOf(o: {
  readonly graph: JsonObject; readonly rounds: string; readonly adapter: Adapter;
  readonly times: Readonly<Record<string, { readonly startedAtMs?: number; readonly endedAtMs?: number }>>;
  readonly open?: true;
}): Record<string, Child> {
  const defs = Array.isArray(o.graph["nodes"]) ? (o.graph["nodes"] as JsonValue[]).filter(isJsonObject) : [];
  const fanOut = (node: string): boolean => {
    const def = defs.find((each) => each["id"] === node);
    return def !== undefined && isJsonObject(def["fanout"]);
  };
  const dirOfKey = (key: string): string => {
    const cut = key.lastIndexOf("#");
    const [node, index] = cut < 0 ? [key, "0"] : [key.slice(0, cut), key.slice(cut + 1)];
    return fanOut(node) ? `${node}.${index}` : node;
  };
  const byKey = new Map<string, { atMs: number; prompt: string; attempt: Attempt }[]>();
  for (const entry of existsSync(o.rounds) ? readdirSync(o.rounds) : []) {
    const at = join(o.rounds, entry);
    if (!statSync(at).isDirectory()) continue;
    const promptFile = join(at, "prompt.json");
    const promptDoc = existsSync(promptFile) ? jsonOut(readFileSync(promptFile, "utf8")) : {};
    const key = String(promptDoc["key"] ?? decodeURIComponent(entry).split("/")[0] ?? "");
    if (key === "") continue;
    const atMs = statSync(promptFile).mtimeMs;
    const stdoutPath = join(at, "stdout");
    const said = existsSync(stdoutPath) ? readFileSync(stdoutPath, "utf8") : "";
    const stderrPath = join(at, "stderr");
    const complaint = existsSync(stderrPath) ? readFileSync(stderrPath, "utf8") : "";
    const heard: Heard = o.adapter.hear({ stdout: said, stderr: complaint });
    const killed = !existsSync(join(at, "exit"));
    const capped = existsSync(join(at, "capped"));
    const ended = typeof heard.end === "string" ? heard.end : heard.end === undefined ? "none" : String(heard.end.kind);
    const reply = (turn: Turn, isLast: boolean): Reply => {
      const text = turn.parts.flatMap((part) => (part.kind === "text" ? [part.text] : [])).join("\n");
      const calls = turn.parts.filter((part) => part.kind === "toolCall").length;
      const death = turn.parts.some((part) => part.kind === "other") && calls === 0 && text === "";
      const stop = death ? "death"
        : !turn.answered ? "error"
          : calls > 0 ? "tool"
            : (ended === "complete" || (ended === "turn-limit" && isLast)) ? "answer"
              : ended === "model-error" && isLast ? "error" : "cut";
      return { text, calls, stop };
    };
    const assistants = heard.turns.filter((turn) => turn.role === "assistant");
    const replies = assistants.map((turn, at2) => reply(turn, at2 === assistants.length - 1 && heard.turns.at(-1) === turn));
    const seen = ["exit", "stdout", "pid"].map((file) => statSync(join(at, file), { throwIfNoEntry: false })?.mtimeMs)
      .filter((at2): at2 is number => at2 !== undefined);
    const endMs = Math.max(atMs, ...seen);
    const saidMs = Math.max(atMs, statSync(stdoutPath, { throwIfNoEntry: false })?.mtimeMs ?? 0);
    const attempt: Attempt = { prompt: String(promptDoc["text"] ?? ""), atMs, replies, saidMs, endMs, capped, killed, ended };
    const entryOf = byKey.get(key) ?? [];
    entryOf.push({ atMs, prompt: String(promptDoc["text"] ?? ""), attempt });
    byKey.set(key, entryOf);
  }
  const children: Record<string, Child> = {};
  for (const [key, list] of byKey) {
    list.sort((a, b) => a.atMs - b.atMs);
    const attempts = list.map((one) => one.attempt);
    const first = attempts[0];
    let last = attempts.at(-1);
    if (first === undefined || last === undefined) continue;
    const endedAt = o.times[key]?.endedAtMs;
    if (typeof endedAt === "number" && endedAt > last.endMs) {
      last = { ...last, endMs: endedAt };
      attempts[attempts.length - 1] = last;
    }
    children[dirOfKey(key)] = { attempts, startMs: first.atMs, endMs: last.endMs, killed: last.killed };
  }
  return children;
}

// The run's own bookkeeping, kept out of the loose-file bag so predicates do not see it as a child's work.
const BOOKKEEPING = new Set(["config.json", "seats.sqlite", "seats.sqlite-wal", "seats.sqlite-shm", "nodes", "work", "rounds",
  "run.sqlite", "run.sqlite-wal", "run.sqlite-shm", "driver.log", "budget_ledger.json"]);

/** The loose regular files sitting directly in `dir` that are not the host's own bookkeeping. */
function looseFiles(dir: string): FileFact[] {
  const out: FileFact[] = [];
  for (const entry of existsSync(dir) ? readdirSync(dir) : []) {
    if (BOOKKEEPING.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (!st.isFile()) continue;
    const bytes = readFileSync(full);
    out.push({ name: entry, path: full, bytes: st.size, sha256: createHash("sha256").update(bytes).digest("hex"), mtimeMs: st.mtimeMs });
  }
  return out;
}

function collectFiles(root: string, dir: string, out: FileFact[]): void {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) collectFiles(root, full, out);
    else if (st.isFile()) {
      out.push({
        name: relative(root, full).split(/[\\/]/).join("/"), path: full, bytes: st.size,
        sha256: createHash("sha256").update(readFileSync(full)).digest("hex"), mtimeMs: st.mtimeMs,
      });
    }
  }
}

function refused(reason: string): Verdict {
  return { outcome: "fail", reason, evidence: { refused: true } };
}

/** Every WOF the suite names, sorted. */
export function wofNames(): readonly string[] {
  return readdirSync(WOFS).filter((file) => file.endsWith(".json")).map((file) => file.slice(0, -5)).sort();
}

/** Runs one WOF: play it, then judge it by its predicate. A WOF whose predicate is missing fails as such. */
export async function proveWof(name: string, play: Play): Promise<Verdict & { readonly wof: string }> {
  let suite: Suite;
  try {
    const mod = await import(join(PREDICATES, `${name}.ts`)) as { suite?: Suite };
    if (mod.suite === undefined) throw new Error(`${name}: proof/predicates/${name}.ts exports no suite`);
    suite = mod.suite;
  } catch (cause) {
    return { ...refused(`${name}: no predicate could be loaded: ${cause instanceof Error ? cause.message : String(cause)}`), wof: name };
  }
  let evidence: Evidence;
  try {
    evidence = await driveWof(name, suite, play);
  } catch (cause) {
    if (cause instanceof CouldNotPlay) return { ...refused(`${name}: the run could not be played: ${cause.message}`), wof: name };
    throw cause;
  }
  return { ...suite.check(evidence), wof: name };
}

async function main(argv: readonly string[]): Promise<number> {
  const flag = (name: string): string | undefined => {
    const at = argv.indexOf(`--${name}`);
    if (at < 0) return undefined;
    const value = argv[at + 1];
    if (value === undefined || value.startsWith("--")) throw new Refusal(`--${name} wants a value`);
    return value;
  };
  if (argv.includes("--list")) {
    for (const name of wofNames()) process.stdout.write(`${name}\n`);
    return 0;
  }
  const harness = flag("on");
  if (harness === undefined) throw new Refusal("say which harness is to run the graphs: --on <harness> [--model <provider/id>]");
  const model = flag("model");
  const only = flag("only")?.split(",").map((one) => one.trim()).filter((one) => one !== "");
  const width = Number(flag("concurrency") ?? "1");
  if (!Number.isInteger(width) || width < 1) throw new Refusal("--concurrency wants a positive integer of WOFs");
  const ordered = (only ?? wofNames());
  const unknown = ordered.filter((name) => !existsSync(join(WOFS, `${name}.json`)));
  if (unknown.length > 0) throw new Refusal(`no such WOF: ${unknown.join(", ")}`);
  if (argv.includes("--keep")) process.env["WEEF_PROOF_KEEP"] = "1";
  const { adapter, entry } = await discovered(harness);
  const play: Play = {
    harness, adapter, ...(entry === undefined ? {} : { entry }), ...(model === undefined ? {} : { model }),
  };
  const verdicts: (Verdict & { readonly wof: string })[] = new Array(ordered.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const at = next;
      next += 1;
      if (at >= ordered.length) return;
      const name = String(ordered[at]);
      try {
        verdicts[at] = await proveWof(name, play);
      } catch (cause) {
        verdicts[at] = { ...refused(`${name}: the run could not be played: ${cause instanceof Error ? cause.message : String(cause)}`), wof: name };
      }
      const ended = verdicts[at] as Verdict;
      process.stdout.write(`${ended.outcome.toUpperCase()}  ${ended.reason}\n`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, Math.max(ordered.length, 1), MAX_CONCURRENCY) }, () => worker()));
  const failed = verdicts.filter((one) => one.outcome === "fail").length;
  const inconclusive = verdicts.filter((one) => one.outcome === "inconclusive").length;
  const passed = verdicts.length - failed - inconclusive;
  // A path inside the checkout is named from the checkout, not from here.
  const document = portable({
    generated_at: new Date().toISOString(), harness, model: model ?? null, concurrency: width,
    verdicts, summary: { run: verdicts.length, passed, failed, inconclusive },
  }, [{ absolute: join(HERE, ".."), spelling: "" }]);
  const out = flag("out") ?? join(tmpdir(), "weef-proof", "results.json");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(document, null, 2)}\n`);
  process.stdout.write(`${String(passed)}/${String(verdicts.length)} proofs passed, ${String(failed)} failed, ${String(inconclusive)} inconclusive -> ${out}\n`);
  if (process.env["WEEF_PROOF_KEEP"] === undefined) discardRuns();
  return failed > 0 ? 1 : inconclusive > 0 ? 3 : 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (cause: unknown) => {
    process.stderr.write(`${cause instanceof Refusal || cause instanceof Error ? cause.message : String(cause)}\n`);
    process.exitCode = 2;
  });
}
