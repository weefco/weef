import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { bareEnv } from "./support/env.ts";
import { procsIn } from "./support/procs.ts";

const repo = join(import.meta.dirname, "../../..");

type Run = { readonly status: number | null; readonly stdout: string; readonly stderr: string };

const run = (argv: readonly string[], cwd: string, env: Record<string, string>, timeout = 120_000): Run =>
  spawnSync(argv[0] ?? "", argv.slice(1), { cwd, env, encoding: "utf8", timeout });

/** The folders below `node_modules` that hold a package of this name. */
const copiesOf = (root: string, name: string): readonly string[] => {
  const found: string[] = [];
  const visit = (dir: string): void => {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest) && (JSON.parse(readFileSync(manifest, "utf8")) as { readonly name?: string }).name === name) found.push(dir);
    if (existsSync(join(dir, "node_modules"))) walk(join(dir, "node_modules"));
  };
  const walk = (modules: string): void => {
    for (const entry of readdirSync(modules, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === ".bin") continue;
      const dir = join(modules, entry.name);
      if (!entry.name.startsWith("@")) {
        visit(dir);
        continue;
      }
      for (const inner of readdirSync(dir, { withFileTypes: true })) if (inner.isDirectory()) visit(join(dir, inner.name));
    }
  };
  walk(join(root, "node_modules"));
  return found;
};

// A harness that prints one answer for every prompt.
const STANDIN = [
  'import { readFileSync } from "node:fs";',
  'import { randomUUID } from "node:crypto";',
  "readFileSync(0, \"utf8\");",
  'const session = process.argv[3] ?? randomUUID();',
  "const say = (line) => process.stdout.write(`${JSON.stringify(line)}\\n`);",
  'say({ type: "session", id: session });',
  'say({ type: "reply", text: "{\\"ok\\":true}", tokens: 0 });',
  'say({ type: "end" });',
  "",
].join("\n");

const ADAPTER = [
  'import { join } from "node:path";',
  'import { linesOf, type Adapter, type Turn } from "@weefco/weef";',
  "",
  "export default {",
  '  name: "stranger",',
  "  keepsMaxTurns: false,",
  "  refuse: () => undefined,",
  "  start: ({ agent, session, args }) => ({ argv: [process.execPath, join(import.meta.dirname, \"stranger-standin.mjs\"), agent.key, ...(session === undefined ? [] : [session]), ...args] }),",
  "  hear: ({ stdout }) => {",
  "    const lines = linesOf(stdout);",
  "    const turns = lines.flatMap((line): Turn[] => line[\"type\"] === \"reply\"",
  "      ? [{ role: \"assistant\", parts: [{ kind: \"text\", text: String(line[\"text\"] ?? \"\") }], answered: true, inputTokens: 0 }]",
  "      : []);",
  "    const session = lines.find(({ type }) => type === \"session\")?.[\"id\"];",
  "    return { turns, ...(typeof session === \"string\" ? { session } : {}), ...(lines.some(({ type }) => type === \"end\") ? { end: \"complete\" as const } : {}) };",
  "  },",
  "} satisfies Adapter;",
  "",
].join("\n");

const IMPORTER = (kind: "js" | "ts"): string => [
  'import { hostEnv, parseGraph, validate } from "@weefco/weef-core";',
  kind === "ts" ? "const text: string = JSON.stringify({ name: \"g\", nodes: [{ id: \"a\", type: \"agent\", goal: \"Say hi.\" }] });" : "const text = JSON.stringify({ name: \"g\", nodes: [{ id: \"a\", type: \"agent\", goal: \"Say hi.\" }] });",
  "const parsed = parseGraph(\"g.json\", text);",
  "const unreadable = parseGraph(\"g.json\", \"{\");",
  "const judged = validate({ name: \"g\", nodes: [{ id: \"a\", type: \"agent\" }] }, hostEnv());",
  kind === "ts" ? "const took: string[] = [];" : "const took = [];",
  "for (const path of [\"@weefco/weef-core/src/engine/admit.ts\", \"@weefco/weef-core/engine/budget.ts\"]) {",
  "  try {",
  "    await import(path);",
  "    took.push(path);",
  "  } catch {",
  "    // refused, as a path outside the exports of the package has to be",
  "  }",
  "}",
  "console.log(JSON.stringify({",
  "  parsed: \"graph\" in parsed,",
  "  unreadable: \"refused\" in unreadable ? unreadable.refused.errorType : undefined,",
  "  refused: judged.ok === false && judged.errors.length > 0,",
  "  took,",
  "}));",
  "",
].join("\n");

const PUBLISHED = ["packages/core", "packages/host", "adapters/claude", "adapters/codex", "adapters/pi", "adapters/pi-durable", "adapters/hermes"] as const;

// A version of the test's own, so that nothing here is taken for the version of a release.
const VERSION = "0.0.1-test.1";

const NAMES = new Set(PUBLISHED.map((dir) => (JSON.parse(readFileSync(join(repo, dir, "package.json"), "utf8")) as { readonly name: string }).name));

const packAll = (tars: string, env: Record<string, string>): void => {
  const packed = run([process.execPath, "run", "pack:all", VERSION, tars], repo, env, 600_000);
  assert.equal(packed.status, 0, `pack:all:\n${packed.stdout}\n${packed.stderr}`);
};

const tgzIn = (tars: string, dir: string): string => {
  const pkg = JSON.parse(readFileSync(join(repo, dir, "package.json"), "utf8")) as { readonly name: string };
  const made = `${pkg.name.replace(/^@/u, "").replace("/", "-")}-${VERSION}.tgz`;
  assert.ok(existsSync(join(tars, made)), `no tarball ${made} for ${dir}`);
  return join(tars, made);
};

test("each published package names the MIT license in its manifest and packs the LICENSE of the root", () => {
  const root = mkdtempSync(join(tmpdir(), "weef-license-"));
  const tars = join(root, "tars");
  const env: Record<string, string> = bareEnv();
  const licence = readFileSync(join(repo, "LICENSE"), "utf8");
  try {
    assert.match(licence, /^MIT License\n\nCopyright \(c\) 2026 Austin Brace and Jacob Hausler\n/u, "the root LICENSE is not MIT with both holders");
    mkdirSync(tars);
    packAll(tars, env);
    for (const dir of PUBLISHED) {
      const pkg = JSON.parse(readFileSync(join(repo, dir, "package.json"), "utf8")) as { readonly license?: string };
      assert.equal(pkg.license, "MIT", `${dir}: its package.json does not name MIT`);
      const tar = tgzIn(tars, dir);
      const listed = run(["tar", "-tzf", tar], root, env);
      assert.equal(listed.status, 0, listed.stderr);
      assert.ok(listed.stdout.split("\n").includes("package/LICENSE"), `${dir}: its tarball carries no LICENSE`);
      const text = run(["tar", "-xzOf", tar, "package/LICENSE"], root, env);
      assert.equal(text.status, 0, text.stderr);
      assert.equal(text.stdout, licence, `${dir}: the LICENSE in its tarball is not the LICENSE of the root`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pack:all refuses a version that is none and writes no tarball", () => {
  const root = mkdtempSync(join(tmpdir(), "weef-pack-refused-"));
  const tars = join(root, "tars");
  const env: Record<string, string> = bareEnv();
  try {
    mkdirSync(tars);
    for (const argv of [[], ["v0.0.1", tars], ["latest", tars], ["1.2", tars], ["", tars]]) {
      const packed = run([process.execPath, "run", "pack:all", ...argv], repo, env, 60_000);
      assert.notEqual(packed.status, 0, `pack:all accepted ${JSON.stringify(argv)}`);
    }
    assert.deepEqual(readdirSync(tars), [], "a refused version left a tarball");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pack:all prints one line for each tarball, in the order of the workspaces, with its absolute path", () => {
  const root = mkdtempSync(join(tmpdir(), "weef-pack-lines-"));
  const tars = join(root, "tars");
  const env: Record<string, string> = bareEnv();
  try {
    mkdirSync(tars);
    const packed = run([process.execPath, "run", "pack:all", VERSION, tars], repo, env, 600_000);
    assert.equal(packed.status, 0, `pack:all:\n${packed.stdout}\n${packed.stderr}`);
    const workspaces = (JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { readonly workspaces: readonly string[] }).workspaces;
    const wanted = workspaces.map((dir) => {
      const name = (JSON.parse(readFileSync(join(repo, dir, "package.json"), "utf8")) as { readonly name: string }).name;
      const made = `${name.replace(/^@/u, "").replace("/", "-")}-${VERSION}.tgz`;
      return `${name}\t${join(tars, made)}`;
    });
    assert.deepEqual(packed.stdout.trimEnd().split("\n"), wanted);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the packed packages install in an empty folder and do the work", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "weef-installed-"));
  const at = join(root, "stranger");
  const tars = join(root, "tars");
  const env: Record<string, string> = { ...bareEnv(), WEEF_HOME: join(root, "home") };
  try {
    mkdirSync(tars);
    packAll(tars, env);
    const core = tgzIn(tars, "packages/core");
    const host = tgzIn(tars, "packages/host");
    const claude = tgzIn(tars, "adapters/claude");
    const piDurable = tgzIn(tars, "adapters/pi-durable");
    const hermes = tgzIn(tars, "adapters/hermes");

    mkdirSync(at);
    writeFileSync(join(at, "package.json"), JSON.stringify({
      name: "stranger",
      version: "1.0.0",
      type: "module",
      dependencies: { "@weefco/weef-core": `file:${core}`, "@weefco/weef": `file:${host}`, "@weefco/weef-claude": `file:${claude}`, "@weefco/weef-pi-durable": `file:${piDurable}`, "@weefco/weef-hermes": `file:${hermes}` },
      // The host names core by version; only core is overridden to its tarball, so another host version is not answered here.
      overrides: { "@weefco/weef-core": `file:${core}` },
    }));
    const installed = run([process.execPath, "install", "--prefer-offline", "--ignore-scripts"], at, env, 300_000);
    assert.equal(installed.status, 0, `install:\n${installed.stdout}\n${installed.stderr}`);

    writeFileSync(join(at, "stranger-standin.mjs"), STANDIN);
    writeFileSync(join(at, "stranger-adapter.ts"), ADAPTER);

    const weef = (...args: string[]): { readonly code: number | null; readonly said: any; readonly text: string } => {
      const said = run([join(at, "node_modules/.bin/weef"), ...args], at, env);
      let out: any;
      try {
        out = JSON.parse(said.stdout);
      } catch {
        out = undefined;
      }
      return { code: said.status, said: out, text: `${said.stdout}${said.stderr}` };
    };

    await t.test("an adapter is added from a file and from the installed package", () => {
      const file = weef("harnesses", "--add", "./stranger-adapter.ts");
      assert.equal(file.code, 0, file.text);
      const packageName = weef("harnesses", "--add", "@weefco/weef-claude");
      assert.equal(packageName.code, 0, packageName.text);
      const durable = weef("harnesses", "--add", "@weefco/weef-pi-durable");
      assert.equal(durable.code, 0, durable.text);
    });

    await t.test("the packed Hermes adapter is there, and what its plugin reads of it", () => {
      const hermes = weef("harnesses", "--add", "@weefco/weef-hermes");
      assert.equal(hermes.code, 0, hermes.text);
      const file = join(at, "reading.mjs");
      writeFileSync(file, [
        'import { billsOf, complaintIn, homeOr, lineOf, nameOf, sessionIn, transcript } from "@weefco/weef-hermes/reading";',
        'console.log(JSON.stringify({ billsOf: typeof billsOf, complaintIn: typeof complaintIn, homeOr: typeof homeOr, lineOf: typeof lineOf, nameOf: typeof nameOf, sessionIn: typeof sessionIn, transcript: typeof transcript }));',
        "",
      ].join("\n"));
      const said = run([process.execPath, file], at, env);
      assert.equal(said.status, 0, said.stderr);
      assert.deepEqual(JSON.parse(said.stdout), { billsOf: "function", complaintIn: "function", homeOr: "function", lineOf: "function", nameOf: "function", sessionIn: "function", transcript: "function" });
    });

    await t.test("a graph with an agent, a gate with a check and a gate with a question ends done", () => {
      writeFileSync(join(at, "g.json"), JSON.stringify({
        name: "g",
        nodes: [
          { id: "a", type: "agent", goal: "Say hi." },
          { id: "ready", type: "gate", after: ["a"], wait: { until_argv: ["/bin/sh", "-c", "echo ok"], every_s: 1, timeout_s: 20 } },
          { id: "go", type: "gate", question: "Ship?", options: ["yes", "no"], after: ["ready"] },
        ],
      }));
      const refused = weef("run", "g.json", "--on", "stranger");
      assert.equal(refused.code, 2, refused.text);
      const approve = (refused.said.refused.commands as readonly { readonly approve: string }[]).map((one) => one.approve).join(",");
      const started = weef("run", "g.json", "--on", "stranger", "--approve", approve);
      assert.equal(started.code, 0, started.text);
      const id = String(started.said.run);
      const held = weef("wait", id, "--timeout", "60");
      assert.equal(held.code, 0, held.text);
      assert.equal(held.said.status, "held", held.text);
      assert.deepEqual(Object.fromEntries(Object.entries(held.said.steps as Record<string, { state: string }>).map(([step, one]) => [step, one.state])),
        { a: "done", ready: "done", go: "asking" });
      assert.equal(weef("release", id, "go", "yes").code, 0);
      const done = weef("wait", id, "--timeout", "60");
      assert.equal(done.code, 0, done.text);
      assert.equal(done.said.status, "done", done.text);
      assert.equal(done.said.steps.go.state, "done");
    });

    await t.test("the shelf of graphs is in the host", () => {
      const shelf = weef("library", "general/issue-triage");
      assert.equal(shelf.code, 0, shelf.text);
      assert.equal(shelf.said.name, "general/issue-triage");
    });

    await t.test("a .js and a .ts file import core, parse a graph and read a refusal", () => {
      for (const kind of ["js", "ts"] as const) {
        const file = join(at, `i.${kind}`);
        writeFileSync(file, IMPORTER(kind));
        const said = run([process.execPath, file], at, env);
        assert.equal(said.status, 0, `${kind}:\n${said.stdout}\n${said.stderr}`);
        assert.deepEqual(JSON.parse(said.stdout), { parsed: true, unreadable: "graph_unreadable", refused: true, took: [] }, kind);
      }
    });

    await t.test("there is one copy of the host and one of core below node_modules", () => {
      assert.equal(copiesOf(at, "@weefco/weef").length, 1, copiesOf(at, "@weefco/weef").join(", "));
      assert.equal(copiesOf(at, "@weefco/weef-core").length, 1, copiesOf(at, "@weefco/weef-core").join(", "));
    });

    await t.test("each tarball carries every file its manifest names, without private and with the version given", () => {
      for (const dir of PUBLISHED) {
        const tar = tgzIn(tars, dir);
        const listed = run(["tar", "-tzf", tar], root, env);
        assert.equal(listed.status, 0, listed.stderr);
        const members = new Set(listed.stdout.split("\n"));
        const read = run(["tar", "-xzOf", tar, "package/package.json"], root, env);
        assert.equal(read.status, 0, read.stderr);
        const manifest = JSON.parse(read.stdout) as {
          readonly version: string;
          readonly private?: boolean;
          readonly exports?: Record<string, string>;
          readonly bin?: Record<string, string>;
          readonly dependencies?: Record<string, string>;
          readonly peerDependencies?: Record<string, string>;
        };
        assert.equal(manifest.version, VERSION, `${dir}: version`);
        assert.equal(manifest.private, undefined, `${dir}: private is still in its manifest`);
        for (const [key, value] of Object.entries({ ...manifest.exports, ...manifest.bin })) {
          assert.ok(members.has(`package/${value.replace(/^\.\//u, "")}`), `${dir}: ${key} names ${value}, which is not in its tarball`);
        }
        assert.deepEqual(Object.keys(manifest.exports ?? {}).filter((key) => key.startsWith("./test/support/")), [], `${dir}: an export below ./test/support/ is left`);
        for (const [name, range] of Object.entries(manifest.dependencies ?? {})) {
          if (NAMES.has(name)) assert.equal(range, VERSION, `${dir}: dependencies.${name}`);
        }
        for (const [name, range] of Object.entries(manifest.peerDependencies ?? {})) {
          if (NAMES.has(name)) assert.equal(range, `^${VERSION}`, `${dir}: peerDependencies.${name}`);
        }
      }
    });

    await t.test("an adapter and the host that are installed together end with one host", () => {
      const pair = join(root, "pair");
      mkdirSync(pair);
      writeFileSync(join(pair, "package.json"), JSON.stringify({
        name: "pair",
        version: "1.0.0",
        private: true,
        dependencies: {
          "@weefco/weef-core": `file:${core}`,
          "@weefco/weef": `file:${host}`,
          "@weefco/weef-claude": `file:${tgzIn(tars, "adapters/claude")}`,
          "@weefco/weef-codex": `file:${tgzIn(tars, "adapters/codex")}`,
          "@weefco/weef-pi": `file:${tgzIn(tars, "adapters/pi")}`,
          "@weefco/weef-pi-durable": `file:${tgzIn(tars, "adapters/pi-durable")}`,
          "@weefco/weef-hermes": `file:${tgzIn(tars, "adapters/hermes")}`,
        },
        overrides: { "@weefco/weef-core": `file:${core}` },
      }));
      const installed = run([process.execPath, "install", "--prefer-offline", "--ignore-scripts"], pair, env, 300_000);
      assert.equal(installed.status, 0, `install:\n${installed.stdout}\n${installed.stderr}`);
      assert.equal(copiesOf(pair, "@weefco/weef").length, 1, copiesOf(pair, "@weefco/weef").join(", "));
    });
  } finally {
    for (let round = 0; round < 3; round += 1) {
      const left = procsIn(root);
      if (left.length === 0) break;
      for (const pid of left) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // it left first
        }
      }
      await sleep(100);
    }
    rmSync(root, { recursive: true, force: true });
  }
  assert.deepEqual(procsIn(root), []);
  assert.equal(existsSync(root), false);
});
