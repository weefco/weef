// Recorded run fixtures are started through `weef run` with the scripted harness, and their traces compared with the recordings.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { diffRecorded, EXIT_TABLE } from "../../core/test/support/observable.ts";
import { strictDiff } from "../../core/test/support/strict-diff.ts";
import { bareEnv } from "./support/env.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "src", "cli.ts");
const ADAPTER = join(HERE, "support", "scripted-adapter.ts");
const TRACE = join(HERE, "support", "trace.ts");
const FIX = join(HERE, "..", "..", "..", "parity", "run-fixtures");
const TEST_PROGRAM = existsSync("/usr/bin/test") ? "/usr/bin/test" : "/bin/test";
/** The recording names the test program where one machine keeps it; the door is handed this machine's. */
const programsHere = (value: unknown): unknown => Array.isArray(value)
  ? value.map(programsHere)
  : value !== null && typeof value === "object"
    ? Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, one]) => [key, programsHere(one)]))
    : value === "/usr/bin/test" ? TEST_PROGRAM : value;
const CLI_AT_ONCE = 4;

/** The host-bound keys, plus the graph-level `include`. */
const HOST_BOUND = ["repo", "bead_close", "profile", "toolsets", "include"] as const;

function graphCarries(graphText: string, key: string): boolean {
  return new RegExp(`"${key}"\\s*:`, "u").test(graphText);
}

/** The `(node, field)` pairs a host-bound graph owes the door, in the spelling `weef` reports them under `refused.errors`. */
function owedCarrierRows(graphText: string): string[] {
  const graph = JSON.parse(graphText) as { [key: string]: unknown };
  const rows: string[] = [];
  for (const node of Array.isArray(graph["nodes"]) ? graph["nodes"] : []) {
    if (node === null || typeof node !== "object" || Array.isArray(node)) continue;
    const carrier = node as { [key: string]: unknown };
    for (const key of HOST_BOUND) {
      if (key !== "include" && key in carrier) rows.push(`${String(carrier["id"])}\u0000${key}`);
    }
  }
  if ("include" in graph) rows.push("graph\u0000include");
  return rows.sort();
}

/** The recorded runs that cannot be played: each tape seeds the run dir before the first wake. */
const NOT_PLAYED: Readonly<Record<string, string>> = {
  "ledger-accept": "the tape seeds artifacts/one.json and artifacts/two.json into the run dir before the first wake, and weef checks the ledger at launch",
  "ledger-refuse-digest": "the tape seeds the artifacts so the ledger can refuse artifacts/two.json for its sha256; unseeded, weef refuses the missing artifact instead",
  "ledger-refuse-missing": "the tape seeds artifacts/one.json so the ledger can refuse item 1; unseeded, weef refuses item 0 as missing instead",
};
const UNSEEDED_START = "the run is over as soon as it starts: crashed: ledger admission";

type Ran = { readonly code: number; readonly out: string; readonly err: string };

function ran(args: readonly string[], env: NodeJS.ProcessEnv, cwd: string): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000, killSignal: "SIGKILL" });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => { out += text; });
    child.stderr.setEncoding("utf8").on("data", (text: string) => { err += text; });
    child.once("error", (cause) => { resolve({ code: -1, out, err: `${err}${cause.message}` }); });
    child.once("close", (code) => { resolve({ code: code ?? -1, out, err }); });
  });
}

async function pool<T, R>(items: readonly T[], atMost: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const done: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const at = next;
      next += 1;
      if (at >= items.length) return;
      done[at] = await run(items[at] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(atMost, 1), Math.max(items.length, 1)) }, () => worker()));
  return done;
}

async function playFixture(name: string): Promise<{ label: string; problems: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), `weef-scripted-${name}-`));
  const home = join(dir, "home");
  mkdirSync(home);
  const problems: string[] = [];
  const graphText = readFileSync(join(FIX, name, "graph.json"), "utf8");
  const scriptText = readFileSync(join(FIX, name, "script.json"), "utf8");
  const script = JSON.parse(scriptText) as { gates?: Record<string, string>; concurrency?: number; item_concurrency?: number };
  // `weef run --concurrency` sets only the agent width, so the test declares both widths in the graph unless it has them.
  const graphDoc = programsHere(JSON.parse(graphText)) as Record<string, unknown>;
  for (const key of ["concurrency", "item_concurrency"] as const) {
    if (!Object.hasOwn(graphDoc, key)) graphDoc[key] = script[key] ?? 1;
  }
  const graphFile = join(dir, "graph.json");
  const scriptFile = join(dir, "script.json");
  writeFileSync(graphFile, JSON.stringify(graphDoc));
  writeFileSync(scriptFile, scriptText);
  writeFileSync(join(home, "config.json"), JSON.stringify({ harnesses: { scripted: { module: ADAPTER } }, seats: 0 }));
  const env: NodeJS.ProcessEnv = { ...bareEnv(), WEEF_HOME: home, WEEF_SCRIPTED: scriptFile };
  const weef = (args: readonly string[]): Promise<Ran> => ran([CLI, ...args], env, dir);
  let started = await weef(["run", graphFile]);
  // A graph whose steps run commands or checks is refused until each is allowed by id (`weef run --approve <ids>`).
  if (started.code === 2) {
    try {
      const no = JSON.parse(started.out) as { refused?: { errorType?: unknown; commands?: { approve?: unknown }[] } };
      const ids = (no.refused?.commands ?? []).map((one) => String(one.approve));
      if (no.refused?.errorType === "exec_approval_required" && ids.length > 0) {
        started = await weef(["run", graphFile, "--approve", ids.join(",")]);
      }
    } catch { /* weef run wrote no JSON; reported below */ }
  }
  let said: { [key: string]: unknown };
  try {
    said = JSON.parse(started.out) as { [key: string]: unknown };
  } catch {
    problems.push(`weef run wrote no JSON document: exit ${String(started.code)} ${started.err.split("\n")[0] ?? started.out.slice(0, 80)}`);
    rmSync(dir, { recursive: true, force: true });
    return { label: name, problems };
  }
  if (NOT_PLAYED[name] !== undefined) {
    const warnings = Array.isArray(said["warnings"]) ? (said["warnings"] as unknown[]).map(String) : [];
    if (started.code !== 0 || !warnings.some((line) => line.startsWith(UNSEEDED_START))) {
      problems.push(`not played because ${NOT_PLAYED[name]}, but weef no longer ends it at its start for the missing seed: exit ${String(started.code)} ${JSON.stringify(warnings)}`);
    }
    rmSync(dir, { recursive: true, force: true });
    return { label: name, problems };
  }
  if (HOST_BOUND.some((key) => graphCarries(graphText, key))) {
    const refused = said["refused"] as { errorType?: unknown; errors?: { node?: unknown; field?: unknown }[] } | undefined;
    const rows = (refused?.errors ?? []).map((row) => `${String(row.node ?? "graph")}\u0000${String(row.field)}`).sort();
    problems.push(...strictDiff(
      { exit: started.code, class: refused?.errorType ?? null, rows, started: said["run"] !== undefined },
      { exit: 2, class: "host_bound_key", rows: owedCarrierRows(graphText), started: false },
    ));
    rmSync(dir, { recursive: true, force: true });
    return { label: name, problems };
  }
  if (started.code !== 0) {
    problems.push(`weef run refused the graph: exit ${String(started.code)} ${started.out.trim().slice(0, 300)}${started.err.trim().slice(0, 300)}`);
    rmSync(dir, { recursive: true, force: true });
    return { label: name, problems };
  }
  const runId = String(said["run"]);
  const gates = script.gates ?? {};
  const answered = new Set<string>();
  // A question the tape answers is released; one with a dueAtMs (a hold timeout) is left to its timer.
  let waited = await weef(["wait", runId]);
  for (let tries = 0; tries < 40; tries++) {
    let brief: { status?: unknown; questions?: { gate?: unknown; dueAtMs?: unknown }[] };
    try {
      brief = JSON.parse(waited.out) as typeof brief;
    } catch {
      problems.push(`weef wait wrote no JSON document: exit ${String(waited.code)} ${waited.err.trim().slice(0, 300)}`);
      break;
    }
    if (brief.status === "running") {
      waited = await weef(["wait", runId]);
      continue;
    }
    if (brief.status !== "held") break;
    const questions = brief.questions ?? [];
    const gate = questions.find((one) => Object.hasOwn(gates, String(one.gate)) && !answered.has(String(one.gate)));
    if (gate === undefined) {
      const due = questions.map((one) => (typeof one.dueAtMs === "number" ? one.dueAtMs : undefined)).filter((at): at is number => at !== undefined);
      if (due.length === 0) break;
      await sleep(Math.max(10, Math.min(...due) - Date.now() + 100));
      waited = await weef(["wait", runId]);
      continue;
    }
    const id = String(gate.gate);
    answered.add(id);
    const released = await weef(["release", runId, id, String(gates[id])]);
    if (released.code !== 0) {
      problems.push(`weef release ${id}=${String(gates[id])} refused: exit ${String(released.code)} ${released.out.trim().slice(0, 300)}`);
      break;
    }
    waited = await weef(["wait", runId]);
  }
  const want = JSON.parse(readFileSync(join(FIX, name, "trace.json"), "utf8")) as { [key: string]: unknown };
  const traced = await ran([TRACE, runId], env, dir);
  if (traced.code !== 0) {
    problems.push(`no trace could be read of ${runId}: exit ${String(traced.code)} ${traced.err.trim().slice(0, 300)}`);
  } else {
    const actual = JSON.parse(traced.out) as { [key: string]: unknown } | null;
    if (actual === null) problems.push(`the run ${runId} has no trace (it is not over and not held)`);
    else problems.push(...diffRecorded(actual, want));
  }
  problems.push(...strictDiff(
    { exit: waited.code },
    { exit: EXIT_TABLE[String(want["verdict"])] },
  ));
  rmSync(dir, { recursive: true, force: true });
  return { label: name, problems };
}

test("a tape's hold_until_file holds the served round until the path exists", async () => {
  const dir = mkdtempSync(join(tmpdir(), "weef-scripted-hold-"));
  const home = join(dir, "home");
  mkdirSync(home);
  const marker = join(dir, "tool-ran");
  const release = join(dir, "release.go");
  const graphFile = join(dir, "graph.json");
  const tapeFile = join(dir, "tape.json");
  writeFileSync(graphFile, JSON.stringify({
    name: "hold",
    nodes: [{ id: "a", type: "agent", goal: "answer" }],
    result: "a",
  }));
  writeFileSync(tapeFile, JSON.stringify({
    agents: { a: { answer: { n: 1 }, tool: `touch '${marker}'`, hold_until_file: release } },
    node_timeout: 20,
  }));
  writeFileSync(join(home, "config.json"), JSON.stringify({ harnesses: { scripted: { module: ADAPTER } }, seats: 0 }));
  const env: NodeJS.ProcessEnv = { ...bareEnv(), WEEF_HOME: home, WEEF_SCRIPTED: tapeFile };
  const weef = (args: readonly string[]): Promise<Ran> => ran([CLI, ...args], env, dir);
  try {
    const started = await weef(["run", graphFile]);
    assert.equal(started.code, 0, started.out + started.err);
    const runId = String((JSON.parse(started.out) as { run?: unknown }).run);
    for (let tries = 0; !existsSync(marker) && tries < 200; tries += 1) await sleep(50);
    assert.ok(existsSync(marker), "the opening tool round never ran");
    await sleep(1000);
    const before = await ran([TRACE, runId], env, dir);
    assert.equal(before.code, 0, before.err);
    assert.equal(JSON.parse(before.out), null, "the served round answered before hold_until_file existed");
    writeFileSync(release, "");
    const waited = await weef(["wait", runId]);
    assert.equal(waited.code, 0, waited.out + waited.err);
    const traced = await ran([TRACE, runId], env, dir);
    assert.equal(traced.code, 0, traced.err);
    const actual = JSON.parse(traced.out) as { nodes?: Record<string, { status?: unknown }> };
    assert.equal(actual.nodes?.["a"]?.status, "done");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tape's tool arm runs under bash, as the faux harness does", async () => {
  const dir = mkdtempSync(join(tmpdir(), "weef-scripted-bash-"));
  const home = join(dir, "home");
  mkdirSync(home);
  const graphFile = join(dir, "graph.json");
  const tapeFile = join(dir, "tape.json");
  writeFileSync(graphFile, JSON.stringify({
    name: "bash",
    nodes: [{ id: "a", type: "agent", goal: "write the note", effects: [{ file: "notes/a.md", min_bytes: 2 }] }],
    result: "a",
  }));
  writeFileSync(tapeFile, JSON.stringify({
    agents: { a: {
      answer: { n: 1 },
      tool: "mkdir -p ../../notes && [[ 1 == 1 ]] && printf 'hello\\n' > ../../notes/a.md",
    } },
    node_timeout: 20,
  }));
  writeFileSync(join(home, "config.json"), JSON.stringify({ harnesses: { scripted: { module: ADAPTER } }, seats: 0 }));
  const env: NodeJS.ProcessEnv = { ...bareEnv(), WEEF_HOME: home, WEEF_SCRIPTED: tapeFile };
  try {
    const started = await ran([CLI, "run", graphFile], env, dir);
    assert.equal(started.code, 0, started.out + started.err);
    const runId = String((JSON.parse(started.out) as { run?: unknown }).run);
    const waited = await ran([CLI, "wait", runId], env, dir);
    assert.equal(waited.code, 0, waited.out + waited.err);
    const traced = await ran([TRACE, runId], env, dir);
    assert.equal(traced.code, 0, traced.err);
    const actual = JSON.parse(traced.out) as {
      verdict?: unknown;
      nodes?: Record<string, { status?: unknown; effect_receipts?: { ok?: unknown; exists?: unknown }[] }>;
    };
    assert.equal(actual.verdict, "done");
    assert.equal(actual.nodes?.["a"]?.status, "done");
    assert.equal(actual.nodes?.["a"]?.effect_receipts?.[0]?.exists, true);
    assert.equal(actual.nodes?.["a"]?.effect_receipts?.[0]?.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an agent that works past its max_turns ends at the limit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "weef-scripted-turns-"));
  const home = join(dir, "home");
  mkdirSync(home);
  writeFileSync(join(dir, "graph.json"), JSON.stringify({ name: "turns", nodes: [{ id: "a", type: "agent", goal: "work", max_turns: 1, retry: { bounded: 0 } }] }));
  writeFileSync(join(dir, "tape.json"), JSON.stringify({ agents: { a: { tool: "true", reply: "past the limit" } } }));
  writeFileSync(join(home, "config.json"), JSON.stringify({ harnesses: { scripted: { module: ADAPTER } } }));
  const env: NodeJS.ProcessEnv = { ...bareEnv(), WEEF_HOME: home, WEEF_SCRIPTED: join(dir, "tape.json") };
  try {
    const started = await ran([CLI, "run", join(dir, "graph.json")], env, dir);
    assert.equal(started.code, 0, started.out + started.err);
    const waited = await ran([CLI, "wait", String((JSON.parse(started.out) as { run?: unknown }).run)], env, dir);
    const { status, steps } = JSON.parse(waited.out) as { status?: unknown; steps?: Record<string, { errorClass?: unknown }> };
    assert.deepEqual([waited.code, status, steps?.["a"]?.errorClass], [1, "failed", "cap_exhausted"], waited.out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run fixtures through weef with the scripted harness", async () => {
  const names = readdirSync(FIX, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(FIX, entry.name, "trace.json")))
    .map((entry) => entry.name)
    .sort();
  const started = Date.now();
  const results = await pool(names, CLI_AT_ONCE, playFixture);
  const bad = results.filter((one) => one.problems.length > 0);
  const played = names.filter((name) => NOT_PLAYED[name] === undefined).length;
  console.log(`conformance: ${String(names.length)} recorded runs (${String(played)} played through weef, ${String(names.length - played)} not played), ${String(bad.length)} disagree, in ${String(Math.round((Date.now() - started) / 1000))}s`);
  if (bad.length > 0) console.log(`disagree: ${bad.map((one) => one.label).join(", ")}`);
  assert.ok(
    bad.length === 0,
    `${String(bad.length)} of ${String(names.length)} recorded runs disagree:\n` +
      bad.slice(0, 10).map((one) => `  ${one.label}:\n    ${one.problems.slice(0, 8).join("\n    ")}`).join("\n") +
      (bad.length > 10 ? `\n  … ${String(bad.length - 10)} more` : ""),
  );
});
