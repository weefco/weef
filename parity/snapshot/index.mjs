// Byte-level behavior snapshot of core, prompts, launch and the CLI against parity/snapshot/baseline; `-- --write` re-records.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { addTmpRoot, dropHostProbeWarnings, setRepoRoot, scrub } from "./scrub.mjs";
import { formatItem, DIFF_ITEM_CAP } from "./diff.mjs";
import { CLI_CASES } from "./cases.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, "..", "..");
setRepoRoot(REPO);

// Pin HOME before any capture or dynamic import so every machine records the same bytes.
process.env["HOME"] = "/root";

const WRITE = process.argv.includes("--write");
const BASELINE_DIR = join(here, "baseline");

// The pinned recipe env: a stable root that is simply absent.
const PIN = join(here, "pin");
const PIN_ROOTS = [join(PIN, "stable_root")];

const CLI_ENV = {
  PATH: "/usr/bin:/bin",
  HOME: "/root",
  WEEF_ARGV_STABLE_ROOTS: PIN_ROOTS[0],
  ...(process.env["TMPDIR"] === undefined ? {} : { TMPDIR: process.env["TMPDIR"] }),
};

const CLI = join(REPO, "packages/host/src/cli.ts");
const ADAPTER = join(REPO, "packages/host/test/support/scripted-adapter.ts");

const t0 = Date.now();
const elapsed = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;

const { corpusEnv } = await import(join(REPO, "parity/corpus-env.ts"));
const { materialize } = await import(join(REPO, "packages/core/src/launch.ts"));
const { parseGraph, validate } = await import(join(REPO, "packages/core/src/index.ts"));
const { fixtureNames, loadFixture, simulate } = await import(join(REPO, "packages/core/test/support/simulate.ts"));

const pinnedEnv = corpusEnv({ argvStableRoots: PIN_ROOTS });

function stringifyStable(value) {
  if (Array.isArray(value)) return `[${value.map(stringifyStable).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${stringifyStable(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** One `weef` subprocess; returns exit code, the scrubbed streams and the raw stdout (for the run id). */
function cliRun(args, env) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: REPO, env });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, 120_000);
    child.stdout.on("data", (d) => { stdout += String(d); });
    child.stderr.on("data", (d) => { stderr += String(d); });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ exit: code ?? -1, stdout: dropHostProbeWarnings(scrub(stdout)), stderr: scrub(stderr), rawStdout: stdout });
    });
  });
}

function walk(dir, skip = new Set()) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) out.push(...walk(join(dir, entry.name), skip));
    else if (entry.isFile() && !skip.has(entry.name)) out.push(join(dir, entry.name));
  }
  return out.sort();
}

/** What the door of core says of one graph as a value: accepted with its warnings and routes, or every refusal row. */
function doorValue(parsed, env) {
  if ("refused" in parsed) return { ok: false, errors: parsed.refused.errors };
  const result = validate(parsed.graph, env);
  if (!result.ok) return { ok: false, errors: result.errors };
  const kept = JSON.parse(dropHostProbeWarnings(JSON.stringify({ warnings: result.warnings })));
  return { ok: true, errors: [], warnings: kept.warnings ?? [], resolvedRoutes: result.resolvedRoutes };
}

const scratch = addTmpRoot(mkdtempSync(join(tmpdir(), "weef-snapshot-")));

// One row per graph: accepted with its warnings and routes, or every refusal row.
const validateTargets = [];
for (const file of walk(join(REPO, "parity/mutations"), new Set(["verdicts.jsonl"]))) {
  validateTargets.push({ id: `mutations/${relative(join(REPO, "parity/mutations"), file).slice(0, -5)}`, path: file });
}
for (const file of walk(join(REPO, "proof/wofs"))) {
  validateTargets.push({ id: `wofs/${relative(join(REPO, "proof/wofs"), file).slice(0, -5)}`, path: file });
}
for (const file of walk(join(REPO, "parity/run-fixtures"), new Set(["script.json", "trace.json"]))) {
  validateTargets.push({ id: `run-fixtures/${relative(join(REPO, "parity/run-fixtures"), file).slice(0, -"/graph.json".length)}`, path: file });
}
const edgeCases = JSON.parse(readFileSync(join(REPO, "packages/core/test/fixtures/edge-cases.json"), "utf8")).cases;
const launchCases = JSON.parse(readFileSync(join(REPO, "packages/core/test/fixtures/launch-cases.json"), "utf8")).cases;
for (const [i, c] of edgeCases.entries()) {
  validateTargets.push({ id: `fixtures/edge-cases/${String(i).padStart(3, "0")}`, parsed: { graph: c.graph } });
}
for (const [i, c] of launchCases.entries()) {
  validateTargets.push({ id: `fixtures/launch-cases/${String(i).padStart(3, "0")}`, parsed: { graph: c.graph } });
}

const parsedTarget = (target) => "parsed" in target ? target.parsed : parseGraph(target.path, readFileSync(target.path, "utf8"));
const validateItems = validateTargets.map((target) => ({
  id: target.id,
  payload: scrub(stringifyStable(doorValue(parsedTarget(target), pinnedEnv))),
}));

// Each fixture is a run in memory over its tape; a row is one prompt as weef wrote it.
const fixtureDir = join(REPO, "parity/run-fixtures");
const segmentOf = (prompt) => String(prompt.launch.workDir.split("/").at(-1));

const promptCaptures = fixtureNames(fixtureDir).map((name) => {
  const rows = [];
  const rounds = new Map();
  const fixture = loadFixture(fixtureDir, name);
  simulate({
    ...fixture,
    onPrompt: (prompt) => {
      const segment = segmentOf(prompt);
      const round = (rounds.get(segment) ?? 0) + 1;
      rounds.set(segment, round);
      rows.push({
        id: `${name}/${segment}/${String(round).padStart(3, "0")}`,
        payload: stringifyStable(scrub(prompt.text)),
      });
    },
  });
  return rows;
});

const promptsItems = promptCaptures.flat();

const launchItems = launchCases.map((c, i) => {
  const args = {
    ...(c.args["name"] === undefined ? {} : { name: c.args["name"] }),
    ...(c.args["concurrency"] === undefined ? {} : { concurrency: c.args["concurrency"] }),
    ...(c.args["item_concurrency"] === undefined ? {} : { itemConcurrency: c.args["item_concurrency"] }),
    ...(c.args["run_context"] === undefined ? {} : { runContext: c.args["run_context"] }),
  };
  const result = materialize(c.graph, args, pinnedEnv);
  // The payload is the door's wire output; the typed model is a parsed second representation and is left out here.
  const wire = result.ok ? { ok: true, graph: result.graph, ...(result.bindings === undefined ? {} : { bindings: result.bindings }) } : result;
  return { id: `${String(i).padStart(3, "0")}/${c["name"]}`, payload: scrub(stringifyStable(wire)) };
});

// Each case has its own WEEF_HOME with the scripted harness; four cases at a time.
const runCliCase = async (testCase) => {
  const home = join(scratch, `case-${testCase.id}`);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.json"), `${JSON.stringify({ harnesses: { scripted: { module: ADAPTER } }, seats: 0 })}\n`);
  const env = {
    ...CLI_ENV,
    WEEF_HOME: home,
    ...(testCase.tape === undefined ? {} : { WEEF_SCRIPTED: join(REPO, testCase.tape) }),
  };
  const steps = [];
  let runId = "";
  for (const step of testCase.steps) {
    const args = step.args.map((arg) => String(arg).replaceAll("%RUN%", runId || "0"));
    const ran = await cliRun(args, env);
    if (runId === "") {
      try {
        const said = JSON.parse(ran.rawStdout);
        if (typeof said?.["run"] === "string") runId = said["run"];
      } catch { /* no JSON stdout names no run */ }
    }
    steps.push({ exit: ran.exit, stdout: ran.stdout, stderr: ran.stderr });
  }
  return { id: testCase.id, payload: stringifyStable(steps) };
};
const cliCaseItems = [];
for (let at = 0; at < CLI_CASES.length; at += 4) {
  cliCaseItems.push(...await Promise.all(CLI_CASES.slice(at, at + 4).map(runCliCase)));
}

const jsonl = (items) => items.map((i) => JSON.stringify(i)).join("\n") + "\n";

const categories = [
  { file: "validate.jsonl", count: "validate", items: validateItems },
  { file: "prompts.jsonl", count: "prompts", items: promptsItems },
  { file: "launch.jsonl", count: "launch", items: launchItems },
  { file: "cli.jsonl", count: "cli", items: cliCaseItems },
];

let problems = 0;
const report = [];
for (const category of categories) {
  const items = [...category.items].sort((a, b) => (a.id < b.id ? -1 : 1));
  const path = category.file.startsWith("/") ? category.file : join(BASELINE_DIR, category.file);
  if (WRITE) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, jsonl(items));
    report.push(`${category.count.padEnd(9)} ${String(items.length).padStart(4)}  recorded`);
    continue;
  }
  if (!existsSync(path)) {
    console.log(`snapshot: no baseline at ${path} — run \`bun run snapshot -- --write\` first`);
    rmSync(scratch, { recursive: true, force: true });
    process.exit(1);
  }
  const want = new Map(readFileSync(path, "utf8").split("\n").filter((l) => l !== "").map((line) => {
    const row = JSON.parse(line);
    return [row.id, row.payload];
  }));
  const got = new Map(items.map((i) => [i.id, i.payload]));
  const bad = [];
  for (const [id, payload] of want) {
    if (!got.has(id)) bad.push({ id: `${category.count}/${id}`, kind: "added" });
    else if (got.get(id) !== payload) bad.push({ id: `${category.count}/${id}`, kind: "diff", want: payload, got: got.get(id) });
  }
  for (const id of got.keys()) if (!want.has(id)) bad.push({ id: `${category.count}/${id}`, kind: "removed" });
  problems += bad.length;
  const shown = bad.slice(0, DIFF_ITEM_CAP);
  for (const item of shown) for (const line of formatItem(item)) console.log(line);
  if (bad.length > shown.length) console.log(`… ${String(bad.length - shown.length)} more mismatched items in ${category.count}`);
  report.push(`${category.count.padEnd(9)} ${String(items.length).padStart(4)}  ${bad.length === 0 ? "ok" : `${String(bad.length)} MISMATCH`}`);
}

for (const line of report) console.log(`snapshot: ${line}`);
if (!WRITE) console.log(`snapshot: ${problems === 0 ? "identical to baseline" : `${String(problems)} mismatched items`} in ${elapsed()}`);
else console.log(`snapshot: baseline written in ${elapsed()}`);
if (problems > 0) process.exitCode = 1;

rmSync(scratch, { recursive: true, force: true });
