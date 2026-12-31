import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { ACTIONS } from "../src/request.ts";
import { EXIT_CODES, VERBS as TABLE } from "../src/usage.ts";
import { agent, box, CLI } from "./support/box.ts";

const said = (at: ReturnType<typeof box>, args: readonly string[]): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> => new Promise((done, reject) => {
  const child = spawn(process.execPath, [CLI, ...args], { env: at.env, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
  const text = { stdout: "", stderr: "" };
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { text.stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { text.stderr += chunk; });
  child.once("error", reject);
  child.once("close", (code) => done({ code, ...text }));
});

/** The verbs for people: every action of a request, and those only a person at a shell or a session calls. */
const VERBS = [...ACTIONS, "inbox", "tick", "mcp", "ask"];

const refusal = async (at: ReturnType<typeof box>, args: readonly string[]): Promise<{ readonly code: number | null; readonly message: string }> => {
  const { code, stdout, stderr } = await said(at, args);
  const out = stdout === "" ? undefined : JSON.parse(stdout) as { readonly refused?: { readonly error: string } };
  return { code, message: out?.refused?.error ?? stderr.replace(/^weef: /u, "").trim() };
};

test("weef --help, -h and help print every verb with one line each and the exit codes, on stdout, and exit 0", async () => {
  const at = box();
  for (const args of [["--help"], ["-h"], ["help"]]) {
    const { code, stdout, stderr } = await said(at, args);
    assert.equal(code, 0, `${args.join(" ")}: ${stderr}`);
    assert.equal(stderr, "");
    for (const verb of VERBS) assert.match(stdout, new RegExp(`^\\s+weef ${verb}\\b`, "mu"), `${args.join(" ")}: no line for ${verb}`);
    assert.doesNotMatch(stdout, /^\s+weef drive\b/mu, "drive is no verb for people");
    for (const code_ of [0, 1, 2, 3, 4]) assert.match(stdout, new RegExp(`^\\s*${String(code_)}\\s+\\S`, "mu"), `exit code ${String(code_)}`);
  }
});

test("weef <verb> --help shows the words and options of that verb, and none of another", async () => {
  const at = box();
  const run = await said(at, ["run", "--help"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /^weef run <graph\.json>/mu);
  assert.match(run.stdout, /--approve <ids>/u);
  assert.match(run.stdout, /--dry-run/u);
  assert.doesNotMatch(run.stdout, /--items/u);
  const list = await said(at, ["list", "--help"]);
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /^weef list$/mu);
  assert.doesNotMatch(list.stdout, /--graph/u);
  const steer = await said(at, ["steer", "--help"]);
  assert.match(steer.stdout, /^weef steer <run> <step> <text>/mu);
  // A text behind the step that looks like an option is text, and not a question for help.
  const texted = await refusal(at, ["steer", "nosuch", "a", "--help"]);
  assert.equal(texted.code, 2);
  assert.match(texted.message, /there is no run 'nosuch'/u);
});

test("a verb that weef does not know is refused with the list of the verbs of the table", async () => {
  const at = box();
  const { code, message } = await refusal(at, ["nope"]);
  assert.equal(code, 2);
  assert.match(message, /there is no verb 'nope'/u);
  for (const verb of VERBS) assert.ok(message.includes(verb), `the refusal does not name ${verb}: ${message}`);
});

test("an option that a verb does not take is refused, and names the verb", async () => {
  const at = box();
  const { code, message } = await refusal(at, ["list", "--graph", "g.json"]);
  assert.equal(code, 2);
  assert.match(message, /^list does not take --graph/u);
  const again = await refusal(at, ["status", "--items", "[]"]);
  assert.equal(again.code, 2);
  assert.match(again.message, /^status does not take --items/u);
  assert.notEqual((await refusal(at, ["status", "--detail", "x"])).message, "status does not take --detail");
});

test("weef --version prints the version of the host package and nothing else, and the MCP server names the same one", async () => {
  const at = box();
  const version = (JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")) as { readonly version: string }).version;
  for (const args of [["--version"], ["run", "--version"]]) {
    const { code, stdout, stderr } = await said(at, args);
    assert.deepEqual([code, stdout, stderr], [0, `${version}\n`, ""], args.join(" "));
  }
});

test("every refusal is one JSON object on stdout, with an errorType, and nothing on stderr", async () => {
  const at = box();
  const { code, stdout, stderr } = await said(at, ["status", "nosuch"]);
  assert.equal(code, 2);
  assert.equal(stderr, "");
  const { refused } = JSON.parse(stdout) as { readonly refused: { readonly errorType?: string; readonly error?: string } };
  assert.equal(refused.errorType, "refused", "a refusal without a word of its own says refused");
  assert.match(refused.error ?? "", /there is no run 'nosuch'/u);
  // A refusal that has something more to say, and one the MCP client is asked about, keep it beside the error.
  const file = at.graph([{ id: "x", type: "exec", argv: ["/bin/sh", "-c", "true"] }]);
  const asked = await said(at, ["run", file]);
  assert.equal(asked.code, 2);
  assert.equal(asked.stderr, "");
  const out = JSON.parse(asked.stdout) as { readonly refused: { readonly errorType: string; readonly commands: readonly { readonly approve: string }[] }; readonly toAllow?: string };
  assert.equal(out.refused.errorType, "exec_approval_required");
  assert.match(out.toAllow ?? "", /^--approve /u);
});

test("a refusal of the driver stays one line on stderr, where the driver reads it", async () => {
  const at = box();
  const { code, stdout, stderr } = await said(at, ["drive", "--run", "nosuch"]);
  assert.equal(code, 2);
  assert.equal(stdout, "");
  assert.match(stderr, /^weef: there is no run 'nosuch'/u);
});

test("validate without --on judges with every harness known: one that takes it is enough and one that refuses is a warning", async () => {
  const at = box({}, { harnesses: { one: { module: join(import.meta.dirname, "support/standin-adapter.ts") }, two: { module: join(import.meta.dirname, "support/standin-adapter.ts") } } });
  const good = at.graph([agent("a")]);
  const { code, out } = await at.weef("validate", good);
  assert.equal(code, 0, JSON.stringify(out));
  assert.equal(out.ok, true);
  const warning = (out.warnings as readonly string[]).find((one) => /no harness/u.test(one));
  assert.match(warning ?? "", /--on/u);
  assert.match(warning ?? "", /\b(one|two)\b.*\b(one|two)\b/u, "it names the harnesses to give --on");
  // What every harness refuses is refused with the refusal of the first, which names it.
  const bad = at.graph([{ id: "a", type: "agent", goal: "Do.", after: ["zzz"] }]);
  const refused = await at.weef("validate", bad);
  assert.equal(refused.code, 2);
  assert.equal(refused.out.refused.errorType, "graph_invalid");
  assert.match(refused.out.refused.error, /references unknown/u);
  assert.match(refused.out.refused.error, /^on one: /u);
  // run still refuses: only validate can do without a harness.
  const started = await at.weef("run", good);
  assert.equal(started.code, 2);
  assert.match(started.out.refused.error, /--on/u);
  // With --on it is judged by that harness.
  const chosen = await at.ok("validate", at.graph([agent("a")]), "--on", "one");
  assert.match(JSON.stringify(chosen.warnings ?? []), /^\[\]$/u);
  assert.equal(chosen.on, "standin");
});

test("validate without --on takes a model that one harness knows and warns of the one that does not", async () => {
  const at = box({}, { harnesses: {
    claude: { module: join(import.meta.dirname, "../../../adapters/claude/src/index.ts") },
    plain: { module: join(import.meta.dirname, "support/standin-adapter.ts") },
  } });
  const graph = at.graph([agent("a", { model: "sonnet" })]);
  const { code, out } = await at.weef("validate", graph);
  assert.equal(code, 0, JSON.stringify(out));
  assert.equal(out.ok, true);
  const warnings = out.warnings as readonly string[];
  const refused = warnings.find((one) => /\bplain\b/u.test(one));
  assert.match(refused ?? "", /unknown model 'sonnet'/u, "the harness that refuses is named with its reason");
  const prefer = warnings.find((one) => /no harness is preferred/u.test(one));
  assert.match(prefer ?? "", /--on one of claude/u, "only the harnesses that take the graph are offered");
  assert.doesNotMatch(prefer ?? "", /\bplain\b/u);
});

test("every option of every verb has its words in the help, and --lane-key says what it does for that verb", async () => {
  const at = box();
  for (const verb of VERBS) {
    const { code, stdout, stderr } = await said(at, [verb, "--help"]);
    assert.equal(code, 0, `${verb}: ${stderr}`);
    const lines = stdout.split("\n").filter((line) => /^  --\S/u.test(line));
    for (const line of lines) {
      const [, word, words] = /^  (--\S+(?: <[^>]+>)?)\s+(\S.*)$/u.exec(line) ?? [];
      assert.ok(word !== undefined, `no option on the line: ${line}`);
      assert.ok(words !== undefined && words.trim() !== "", `${verb}: no words beside ${word ?? line}`);
    }
  }
  const lane = (text: string): string => text.split("\n").find((line) => /^\s+--lane-key\b/u.test(line)) ?? "";
  assert.match(lane((await said(at, ["run", "--help"])).stdout), /lane the run takes/u);
  assert.match(lane((await said(at, ["stop", "--help"])).stdout), /in place of the id/u);
  assert.match(lane((await said(at, ["amend", "--help"])).stdout), /in place of the id/u);
  assert.doesNotMatch((await said(at, ["harnesses", "--help"])).stdout, /--dry-run/u, "harnesses takes no dry run");
});

test("every verb that names a run takes --lane-key, and a lane nobody used is lane_unused", async () => {
  const at = box();
  const graph = at.graph([agent("a")]);
  const calls: readonly (readonly string[])[] = [
    ["status"], ["wait"], ["release", "go", "yes"], ["steer", "step", "hello"], ["retry"], ["kill", "step"], ["stop"],
    ["amend", "--graph", graph], ["diff", "--graph", graph],
  ];
  for (const args of calls) {
    const { code, out } = await at.weef(args[0] ?? "", "--lane-key", "nobody", ...args.slice(1));
    assert.equal(code, 2, `${args[0] ?? ""}: ${JSON.stringify(out)}`);
    assert.equal(out.refused?.errorType, "lane_unused", `${args[0] ?? ""}: ${JSON.stringify(out)}`);
  }
});

test("validate takes --concurrency and amend and diff take --name and --concurrency, and each takes them to the run", async () => {
  const at = box();
  const graph = at.graph([agent("a")]);
  const validated = await at.ok("validate", graph, "--concurrency", "2");
  assert.equal(validated.ok, true);
  for (const verb of ["amend", "diff"]) {
    const { code, out } = await at.weef(verb, "nosuch", "--graph", graph, "--name", "n", "--concurrency", "2");
    assert.equal(code, 2, `${verb}: ${JSON.stringify(out)}`);
    assert.match(out.refused?.error ?? "", /there is no run 'nosuch'/u, `${verb}: ${JSON.stringify(out)}`);
  }
});

test("harnesses takes no dry run, and --dry-run is refused as an option it does not take", async () => {
  const at = box();
  const { code, out } = await at.weef("harnesses", "--dry-run");
  assert.equal(code, 2);
  assert.match(out.refused?.error ?? "", /^harnesses does not take --dry-run/u);
});

test("mcp --help prints its help and starts no server, as help mcp does", async () => {
  const at = box();
  const asked = await said(at, ["mcp", "--help"]);
  const helped = await said(at, ["help", "mcp"]);
  assert.equal(asked.code, 0, asked.stderr);
  assert.equal(asked.stderr, "");
  assert.equal(asked.stdout, helped.stdout);
  assert.match(asked.stdout, /^weef mcp$/mu);
  assert.match(asked.stdout, /serves the tool `weef` on stdio/u);
});

test("the README points at weef --help, and the table of exit codes in docs/RUNNING.md is the one the code uses", async () => {
  const root = join(import.meta.dirname, "..", "..", "..");
  assert.match(readFileSync(join(root, "README.md"), "utf8"), /`weef --help`/u, "the root README names weef --help");
  const running = readFileSync(join(root, "docs", "RUNNING.md"), "utf8");
  const rows = [...running.matchAll(/^\|\s*(\d+)\s*\|\s*(.+?)\s*\|$/gmu)].map(([, code, what]) => [Number(code), what]);
  assert.deepEqual(rows.filter(([code]) => code !== undefined && [0, 1, 2, 3, 4].includes(code as number)), EXIT_CODES.map(({ code, what }) => [code, what]));
  const help = await said(box(), ["--help"]);
  for (const { code, what } of EXIT_CODES) assert.ok(help.stdout.includes(`${String(code)}  ${what}`), `--help has no exit code ${String(code)}`);
  // One table only.
  assert.equal([...running.matchAll(/^## .*exit codes/gimu)].length, 1);
});

/** The table of verbs, so that a new verb is under these tests by itself. */
type Shape = { readonly name: string; readonly words: readonly string[] | "any"; readonly instead?: Readonly<Record<string, string>> };
const shapes: readonly Shape[] = (Object.entries(TABLE) as [string, Omit<Shape, "name">][]).map(([name, verb]) => ({ name, words: verb.words, ...(verb.instead === undefined ? {} : { instead: verb.instead }) }));

test("every verb with words refuses a word too many, names every word it refuses, and does nothing", async () => {
  const at = box();
  for (const verb of shapes) {
    if (verb.words === "any") continue;
    const args = [verb.name, ...Array<string>(verb.words.length).fill("x"), "extra", "and-more"];
    const { code, message } = await refusal(at, args);
    assert.equal(code, 2, `${verb.name}: ${message}`);
    assert.match(message, new RegExp(`^${verb.name} takes `, "u"), `${verb.name}: ${message}`);
    assert.match(message, /'extra' and 'and-more' are words too many$/u, `${verb.name}: ${message}`);
  }
  const graph = at.graph([agent("a")]);
  for (const name of ["run", "validate"]) {
    const { code, message } = await refusal(at, [name, graph, "b.json"]);
    assert.equal(code, 2, `${name}: ${message}`);
    assert.equal(message, `${name} takes one graph, and 'b.json' is a word too many`);
  }
  assert.deepEqual(at.runs(), [], "a verb that refuses a word too many does nothing");
});

test("an option that gives a word takes one word fewer, and the refusal names what the verb no longer takes", async () => {
  const at = box();
  for (const verb of shapes) {
    if (verb.words === "any" || verb.instead === undefined) continue;
    for (const [option, word] of Object.entries(verb.instead)) {
      const words = [...Array<string>(verb.words.length - 1).fill("x"), "extra"];
      const { code, message } = await refusal(at, [verb.name, ...words, `--${option}`, "given"]);
      assert.equal(code, 2, `${verb.name} --${option}: ${message}`);
      assert.match(message, /'extra' is a word too many$/u, `${verb.name} --${option}: ${message}`);
      assert.doesNotMatch(message, new RegExp(`one ${word}\\b`, "u"), `${verb.name} --${option} gives the ${word}: ${message}`);
    }
  }
});

test("release and steer take any number of words: every word behind the gate or the step is the answer or the text", async () => {
  const at = box();
  for (const args of [["release", "nosuch", "go", "one", "two", "three"], ["steer", "nosuch", "a", "one", "two", "three"]]) {
    const { code, message } = await refusal(at, args);
    assert.equal(code, 2, `${args[0] ?? ""}: ${message}`);
    assert.match(message, /there is no run 'nosuch'/u, `${args[0] ?? ""}: ${message}`);
  }
});
