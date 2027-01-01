import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { bareEnv } from "./support/env.ts";
import { procsIn } from "./support/procs.ts";

const repo = join(import.meta.dirname, "../../..");
const PROG = "claude is not on the PATH: install Claude Code: https://code.claude.com/docs/en/setup";

type Said = { readonly code: number | null; readonly out: any; readonly text: string; readonly error: string | undefined };

const cleanEnv = (home: string, path: string, more: Readonly<Record<string, string>> = {}): Record<string, string> => {
  const env: Record<string, string> = bareEnv();
  delete env["STANDIN_SESSION"];
  delete env["CLAUDECODE"];
  delete env["CLAUDE_CODE_CHILD_SESSION"];
  return { ...env, WEEF_HOME: home, PATH: path, ...more };
};

const linesOf = (file: string): readonly string[] => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line !== "") : [];

/** An adapter written in a file of its own, with no import: what a person adds by hand. */
const staticAdapter = (name: string): string => [
  "export default {",
  `  name: ${JSON.stringify(name)},`,
  "  keepsMaxTurns: false,",
  "  refuse: () => undefined,",
  "  start: () => ({ argv: [process.execPath, \"-e\", \"\"] }),",
  "  hear: () => ({",
  "    session: \"made-up-session\",",
  "    turns: [{ role: \"assistant\", parts: [{ kind: \"text\", text: \"ok\" }], answered: true, inputTokens: 0 }],",
  "    end: \"complete\",",
  "  }),",
  "};",
  "",
].join("\n");

/** A package of the host's scope on disk, with or without the peer that makes it an adapter. */
const packageDir = (at: string, name: string, adapterName: string, peers: Readonly<Record<string, string>> | undefined): void => {
  const dir = join(at, "node_modules", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({
    name, version: "1.0.0", type: "module", exports: { ".": "./index.ts" }, ...(peers === undefined ? {} : { peerDependencies: peers }),
  }));
  writeFileSync(join(dir, "index.ts"), staticAdapter(adapterName));
};

// A stand-in `claude`: one reply for work, the recorded logged-out shape for the other, and one line of session env per start.
const FAKE_CLAUDE = `#!/bin/sh
cat >/dev/null
printf '%s|%s|%s\\n' "\${CLAUDE_CODE_SESSION_ID:-}" "\${CLAUDECODE:-}" "\${CLAUDE_CODE_CHILD_SESSION:-}" >> "$WEEF_SEEN"
if [ "$FAKE_CLAUDE_MODE" = "logged-out" ]; then
  printf '%s\\n' '{"type":"system","subtype":"init","session_id":"00000000-0000-4000-8000-000000000001","model":"some-model"}' '{"type":"assistant","message":{"id":"msg_0001","model":"<synthetic>","role":"assistant","content":[{"type":"text","text":"Not logged in · Please run /login"}],"usage":{"input_tokens":0,"output_tokens":0}},"session_id":"00000000-0000-4000-8000-000000000001","error":"authentication_failed","is_api_error_message":true,"api_error":"no_credential"}' '{"type":"result","subtype":"success","is_error":true,"num_turns":1,"terminal_reason":"api_error","api_error":"no_credential","api_error_status":null,"result":"Not logged in · Please run /login","session_id":"00000000-0000-4000-8000-000000000001","usage":{"input_tokens":0,"output_tokens":0}}'
  exit 1
fi
printf '%s\\n' '{"type":"system","subtype":"init","session_id":"s-claude","model":"some-model"}' '{"type":"assistant","message":{"id":"m1","type":"message","role":"assistant","model":"some-model","stop_reason":"end_turn","content":[{"type":"text","text":"Hi."}],"usage":{"input_tokens":1,"output_tokens":1,"cache_creation_input_tokens":0,"cache_read_input_tokens":0}},"parent_tool_use_id":null,"session_id":"s-claude"}' '{"type":"result","subtype":"success","is_error":false,"result":"Hi.","session_id":"s-claude","num_turns":1,"usage":{"input_tokens":1,"output_tokens":1,"cache_creation_input_tokens":0,"cache_read_input_tokens":0}}'
`;

test("a stranger's first run with the installed packages", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "weef-first-"));
  const tars = join(root, "tars");
  mkdirSync(tars);
  const packEnv = cleanEnv(join(root, "pack-home"), process.env["PATH"] ?? "/usr/bin:/bin");
  const tgz = (dir: string): string => {
    const pkg = JSON.parse(readFileSync(join(repo, dir, "package.json"), "utf8")) as { readonly name: string };
    const prefix = `${pkg.name.replace(/^@/u, "").replace("/", "-")}-`;
    const before = new Set(readdirSync(tars));
    const packed = spawnSync(process.execPath, ["pm", "pack", "--destination", tars], { cwd: join(repo, dir), env: packEnv, encoding: "utf8", timeout: 300_000 });
    assert.equal(packed.status, 0, `pack ${dir}:\n${packed.stdout}\n${packed.stderr}`);
    const made = readdirSync(tars).find((file) => !before.has(file) && file.startsWith(prefix) && file.endsWith(".tgz"));
    assert.ok(made !== undefined, `no tarball for ${dir}`);
    return join(tars, made);
  };
  let core = "";
  const install = (at: string, deps: Readonly<Record<string, string>>): void => {
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, "package.json"), JSON.stringify({
      name: "stranger", version: "1.0.0", type: "module", dependencies: deps, overrides: { "@weefco/weef-core": `file:${core}` },
    }));
    const done = spawnSync(process.execPath, ["install", "--prefer-offline", "--ignore-scripts"], { cwd: at, env: packEnv, encoding: "utf8", timeout: 300_000 });
    assert.equal(done.status, 0, `install in ${at}:\n${done.stdout}\n${done.stderr}`);
  };
  const weef = (at: string, env: Record<string, string>, cwd: string, ...args: readonly string[]): Said => {
    const given = spawnSync(process.execPath, [join(at, "node_modules/@weefco/weef/src/cli.ts"), ...args], { cwd, env, encoding: "utf8", timeout: 120_000 });
    let out: any;
    try {
      out = JSON.parse(given.stdout);
    } catch {
      out = undefined;
    }
    return { code: given.status, out, text: `${given.stdout}${given.stderr}`, error: typeof out?.refused?.error === "string" ? out.refused.error : undefined };
  };
  const runs = (home: string): readonly string[] => existsSync(join(home, "runs")) ? readdirSync(join(home, "runs")) : [];
  const graph = (file: string, nodes: readonly object[]): string => {
    writeFileSync(file, JSON.stringify({ name: "hello", nodes }));
    return file;
  };
  try {
    core = tgz("packages/core");
    const host = tgz("packages/host");
    const claude = tgz("adapters/claude");
    const at1 = join(root, "installed");
    install(at1, { "@weefco/weef-core": `file:${core}`, "@weefco/weef": `file:${host}`, "@weefco/weef-claude": `file:${claude}` });
    const at2 = join(root, "bare");
    install(at2, { "@weefco/weef-core": `file:${core}`, "@weefco/weef": `file:${host}` });

    const bin = join(root, "bin");
    const noBin = join(root, "no-bin");
    mkdirSync(noBin);
    mkdirSync(bin);
    writeFileSync(join(bin, "claude"), FAKE_CLAUDE);
    chmodSync(join(bin, "claude"), 0o755);
    const work1 = join(root, "work1");
    mkdirSync(work1);
    const hello1 = graph(join(work1, "hello.json"), [{ id: "a", type: "agent", goal: "Say hello." }]);

    await t.test("without claude on the PATH it is refused, with one line, before anything starts", () => {
      const home = join(root, "home-no-program");
      mkdirSync(home);
      const seen = join(root, "seen-no-program");
      const env = cleanEnv(home, `${noBin}:/usr/bin:/bin`, { FAKE_CLAUDE_MODE: "work", WEEF_SEEN: seen });
      for (const args of [["run", hello1, "--on", "claude"], ["run", hello1, "--on", "claude", "--dry-run"]] as const) {
        const said = weef(at1, env, work1, ...args);
        assert.equal(said.code, 2, `${args.join(" ")}: ${said.text}`);
        assert.equal(said.error, PROG, args.join(" "));
      }
      // The graph can be judged where nobody runs it, as in CI.
      const judged = weef(at1, env, work1, "validate", hello1, "--on", "claude");
      assert.deepEqual([judged.code, judged.out.ok, judged.out.warnings], [0, true, [PROG]], judged.text);
      // A file on the PATH that cannot be run is no program either.
      const deadBin = join(root, "dead-bin");
      mkdirSync(deadBin);
      writeFileSync(join(deadBin, "claude"), "#!/bin/sh\n");
      chmodSync(join(deadBin, "claude"), 0o644);
      const dead = weef(at1, cleanEnv(home, `${deadBin}:/usr/bin:/bin`), work1, "run", hello1, "--on", "claude");
      assert.deepEqual([dead.code, dead.error], [2, PROG], dead.text);
      assert.deepEqual(runs(home), []);
      assert.equal(existsSync(seen), false, "nothing was started");
    });

    await t.test("without the adapter package the refusal names the package to install", () => {
      const home = join(root, "home-no-adapter");
      mkdirSync(home);
      const work = join(root, "work2");
      mkdirSync(work);
      const hello = graph(join(work, "hello.json"), [{ id: "a", type: "agent", goal: "Say hello." }]);
      const env = cleanEnv(home, `${bin}:/usr/bin:/bin`, { FAKE_CLAUDE_MODE: "work", WEEF_SEEN: join(root, "seen-no-adapter") });
      for (const args of [["run", hello, "--on", "claude"], ["validate", hello, "--on", "claude"], ["run", hello, "--on", "claude", "--dry-run"]] as const) {
        const said = weef(at2, env, work, ...args);
        assert.equal(said.code, 2, `${args.join(" ")}: ${said.text}`);
        assert.equal(said.error, "this machine has no harness 'claude' for weef: bun add -g @weefco/weef-claude", args.join(" "));
      }
      assert.deepEqual(runs(home), []);
      assert.equal(existsSync(join(home, "config.json")), false);
      const none = weef(at2, env, work, "run", hello);
      assert.deepEqual([none.code, none.error], [2, "this machine has no harness for weef: bun add -g @weefco/weef-<harness>, or weef harnesses --add <module of an adapter>"], none.text);
      // A name that could be no package is not told to install one.
      const odd = weef(at2, env, work, "run", hello, "--on", "Not_A_Package");
      assert.equal(odd.code, 2, odd.text);
      assert.equal(odd.error, "this machine has no harness 'Not_A_Package' for weef: weef harnesses --add <module of an adapter>", odd.text);
    });

    await t.test("the session variable of an installed adapter names the session that asks", () => {
      const home = join(root, "home-asks");
      mkdirSync(home);
      const nobody = weef(at1, cleanEnv(home, "/usr/bin:/bin"), work1, "inbox");
      assert.deepEqual([nobody.code, nobody.error], [2, "no session asks: --owner <harness>:<id> names one"], nobody.text);
      const asks = weef(at1, cleanEnv(home, "/usr/bin:/bin", { CLAUDE_CODE_SESSION_ID: "outer-session" }), work1, "inbox");
      assert.equal(asks.code, 0, asks.text);
    });

    await t.test("with the packages and an empty home, --on claude runs, writes no config, and passes no session variable", () => {
      const home = join(root, "home-work");
      mkdirSync(home);
      const seen = join(root, "seen-work");
      const env = cleanEnv(home, `${bin}:/usr/bin:/bin`, {
        FAKE_CLAUDE_MODE: "work", WEEF_SEEN: seen,
        CLAUDE_CODE_SESSION_ID: "outer-session", CLAUDECODE: "1", CLAUDE_CODE_CHILD_SESSION: "child",
      });
      const started = weef(at1, env, work1, "run", hello1, "--on", "claude");
      assert.equal(started.code, 0, started.text);
      assert.equal(started.out.on, "claude", started.text);
      const id = String(started.out.run);
      const ended = weef(at1, env, work1, "wait", id, "--timeout", "60");
      assert.equal(ended.code, 0, ended.text);
      assert.deepEqual([ended.out.status, ended.out.steps.a.state], ["done", "done"], ended.text);
      assert.equal(existsSync(join(home, "config.json")), false, "an installed harness is never written to the config");
      assert.deepEqual(linesOf(seen), ["||"], "the agent got none of the session variables around weef");
      const judged = weef(at1, env, work1, "validate", hello1);
      assert.equal(judged.code, 0, judged.text);
      assert.equal(judged.out.on, "claude", judged.text);
      assert.deepEqual(linesOf(seen), ["||"], "validate starts no program");
    });

    await t.test("a logged-out claude fails after one try, whatever retry says, and names the command", () => {
      const home = join(root, "home-logged-out");
      mkdirSync(home);
      const work = join(root, "work-logged-out");
      mkdirSync(work);
      const hello = graph(join(work, "hello.json"), [{ id: "a", type: "agent", goal: "Say hello.", retry: { transient: 5, bounded: 5 } }]);
      const seen = join(root, "seen-logged-out");
      const env = cleanEnv(home, `${bin}:/usr/bin:/bin`, {
        FAKE_CLAUDE_MODE: "logged-out", WEEF_SEEN: seen,
        CLAUDE_CODE_SESSION_ID: "outer-session", CLAUDECODE: "1", CLAUDE_CODE_CHILD_SESSION: "child",
      });
      const started = weef(at1, env, work, "run", hello, "--on", "claude");
      assert.equal(started.code, 0, started.text);
      const id = String(started.out.run);
      const ended = weef(at1, env, work, "wait", id, "--timeout", "60");
      assert.equal(ended.code, 1, ended.text);
      assert.equal(ended.out.status, "failed", ended.text);
      assert.deepEqual([ended.out.steps.a.state, ended.out.steps.a.errorClass], ["failed", "not_logged_in"], ended.text);
      assert.equal(ended.out.steps.a.error, "model error: not logged in: run claude auth login (Not logged in · Please run /login)", ended.text);
      assert.equal(linesOf(seen).length, 1, "the program was started once");
      assert.deepEqual(readdirSync(join(home, "runs", id, "rounds")).length, 1, "one round was written");
      assert.equal(existsSync(join(home, "config.json")), false);
    });

    await t.test("a program that is gone after the start is named by the shell under weef, and not weef-round", () => {
      const home = join(root, "home-later");
      mkdirSync(home);
      const binLater = join(root, "bin-later");
      mkdirSync(binLater);
      writeFileSync(join(binLater, "claude"), FAKE_CLAUDE);
      chmodSync(join(binLater, "claude"), 0o755);
      const gate = join(home, "gate.ok");
      const hello = graph(join(home, "gated.json"), [
        { id: "wait", type: "gate", wait: { until_argv: ["/bin/sh", "-c", `test -f ${gate}`], every_s: 1, timeout_s: 30 } },
        { id: "a", type: "agent", goal: "Say hello.", after: ["wait"], retry: { transient: 0, bounded: 0 } },
      ]);
      const env = cleanEnv(home, `${binLater}:/usr/bin:/bin`, { FAKE_CLAUDE_MODE: "work", WEEF_SEEN: join(root, "seen-later") });
      const asked = weef(at1, env, home, "run", hello, "--on", "claude");
      assert.equal(asked.code, 2, asked.text);
      const approve = (asked.out.refused.commands as readonly { readonly approve: string }[]).map((one) => one.approve).join(",");
      const started = weef(at1, env, home, "run", hello, "--on", "claude", "--approve", approve);
      assert.equal(started.code, 0, started.text);
      rmSync(join(binLater, "claude"));
      writeFileSync(gate, "");
      const ended = weef(at1, env, home, "wait", String(started.out.run), "--timeout", "60");
      assert.equal(ended.code, 1, ended.text);
      assert.match(ended.out.steps.a.error ?? "", /weef: (?:\d+|line \d+): claude: (?:not found|command not found)/u, ended.text);
      assert.doesNotMatch(ended.out.steps.a.error ?? "", /weef-round/u, ended.text);
    });

    await t.test("harnesses --add finds a package where the host is installed, from another folder, and refuses a folder with the file", () => {
      const home = join(root, "home-add");
      mkdirSync(home);
      const elsewhere = join(root, "elsewhere");
      mkdirSync(elsewhere);
      const env = cleanEnv(home, "/usr/bin:/bin");
      const added = weef(at1, env, elsewhere, "harnesses", "--add", "@weefco/weef-claude");
      assert.equal(added.code, 0, added.text);
      assert.equal(added.out.added, "claude", added.text);
      const saved = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { readonly harnesses: Record<string, { readonly module: string }> };
      assert.ok(saved.harnesses["claude"]?.module.endsWith("/node_modules/@weefco/weef-claude/src/index.ts"), JSON.stringify(saved));
      const folder = weef(at1, env, elsewhere, "harnesses", "--add", join(at1, "node_modules/@weefco/weef-claude"));
      assert.equal(folder.code, 2, folder.text);
      assert.match(folder.error ?? "", /is a folder: name the file of the adapter in it$/u, folder.text);
    });

    await t.test("a file the config names that is gone is named, with what to do", () => {
      const home = join(root, "home-gone");
      mkdirSync(home);
      const missing = join(root, "gone-adapter.ts");
      writeFileSync(join(home, "config.json"), JSON.stringify({ harnesses: { gone: { module: missing } } }));
      const env = cleanEnv(home, "/usr/bin:/bin");
      for (const args of [["run", hello1, "--on", "gone"], ["validate", hello1, "--on", "gone"]] as const) {
        const said = weef(at1, env, work1, ...args);
        assert.equal(said.code, 2, said.text);
        assert.ok(said.error?.includes(missing) === true, said.text);
        assert.match(said.error ?? "", /add it again with weef harnesses --add/u, said.text);
      }
    });

    await t.test("a package from the folder one stands in is added, and its adapter needs no program member", () => {
      const world = join(root, "world");
      packageDir(world, "@weefco/weef-mine", "mine", { "@weefco/weef": "0.0.0" });
      const home = join(root, "home-mine");
      mkdirSync(home);
      const env = cleanEnv(home, "/usr/bin:/bin");
      const added = weef(at1, env, world, "harnesses", "--add", "@weefco/weef-mine");
      assert.equal(added.code, 0, added.text);
      assert.equal(added.out.added, "mine", added.text);
      const started = weef(at1, env, world, "run", hello1, "--on", "mine");
      assert.equal(started.code, 0, started.text);
      assert.equal(started.out.on, "mine", started.text);
      const ended = weef(at1, env, world, "wait", String(started.out.run), "--timeout", "60");
      assert.deepEqual([ended.code, ended.out.status], [0, "done"], ended.text);
    });

    await t.test("what the config has under a name wins over the installed adapter of that name", () => {
      const home = join(root, "home-override");
      mkdirSync(home);
      const local = join(root, "local-claude.ts");
      writeFileSync(local, staticAdapter("claude"));
      writeFileSync(join(home, "config.json"), JSON.stringify({ harnesses: { claude: { module: local } } }));
      const env = cleanEnv(home, "/usr/bin:/bin");
      const started = weef(at1, env, work1, "run", hello1, "--on", "claude");
      assert.equal(started.code, 0, started.text);
      assert.equal(started.out.on, "claude", started.text);
      const ended = weef(at1, env, work1, "wait", String(started.out.run), "--timeout", "60");
      assert.equal(ended.out.status, "done", ended.text);
    });

    await t.test("only installed adapters are found without the config; a package without the host peer is not one", () => {
      packageDir(at2, "@weefco/weef-nope", "nope", undefined);
      packageDir(at2, "@weefco/weef-alpha", "alpha", { "@weefco/weef": "0.0.0" });
      const home = join(root, "home-installed");
      mkdirSync(home);
      const work = join(root, "work-installed");
      mkdirSync(work);
      const hello = graph(join(work, "hello.json"), [{ id: "a", type: "agent", goal: "Say hello." }]);
      const env = cleanEnv(home, "/usr/bin:/bin");
      // The one installed adapter needs no name.
      const one = weef(at2, env, work, "run", hello);
      assert.equal(one.code, 0, one.text);
      assert.equal(one.out.on, "alpha", one.text);
      const oneEnded = weef(at2, env, work, "wait", String(one.out.run), "--timeout", "60");
      assert.equal(oneEnded.out.status, "done", oneEnded.text);
      const judgedOne = weef(at2, env, work, "validate", hello);
      assert.deepEqual([judgedOne.code, judgedOne.out.on], [0, "alpha"], judgedOne.text);
      const nope = weef(at2, env, work, "run", hello, "--on", "nope");
      assert.deepEqual([nope.code, nope.error], [2, "this machine has no harness 'nope' for weef: installed alpha; bun add -g @weefco/weef-nope"], nope.text);

      packageDir(at2, "@weefco/weef-beta", "beta", { "@weefco/weef": "0.0.0" });
      const two = weef(at2, env, work, "run", hello);
      assert.equal(two.code, 2, two.text);
      assert.match(two.error ?? "", /say which harness is to run it, with --on: installed alpha, beta$/u, two.text);

      const setHome = join(root, "home-two-set");
      mkdirSync(setHome);
      const solo = join(root, "solo.ts");
      writeFileSync(solo, staticAdapter("solo"));
      writeFileSync(join(setHome, "config.json"), JSON.stringify({ harnesses: { one: { module: solo }, two: { module: solo } } }));
      const listed = weef(at2, cleanEnv(setHome, "/usr/bin:/bin"), work, "run", hello);
      assert.equal(listed.code, 2, listed.text);
      assert.match(listed.error ?? "", /say which harness is to run it, with --on: set one, two; installed alpha, beta$/u, listed.text);

      const oneHome = join(root, "home-one-set");
      mkdirSync(oneHome);
      writeFileSync(join(oneHome, "config.json"), JSON.stringify({ harnesses: { solo: { module: solo } } }));
      const chosen = weef(at2, cleanEnv(oneHome, "/usr/bin:/bin"), work, "run", hello);
      assert.equal(chosen.code, 0, chosen.text);
      assert.equal(chosen.out.on, "solo", chosen.text);
    });

    await t.test("two set and one installed refuse a run with both lists, and no installed adapter is taken over the set", () => {
      const home = join(root, "home-two-set-one-installed");
      mkdirSync(home);
      const solo = join(root, "solo-two.ts");
      writeFileSync(solo, staticAdapter("solo"));
      writeFileSync(join(home, "config.json"), JSON.stringify({ harnesses: { one: { module: solo }, two: { module: solo } } }));
      const env = cleanEnv(home, "/usr/bin:/bin");
      for (const args of [["run", hello1, "--dry-run"], ["run", hello1]] as const) {
        const said = weef(at1, env, work1, ...args);
        assert.equal(said.code, 2, `${args.join(" ")}: ${said.text}`);
        assert.equal(said.error, "say which harness is to run it, with --on: set one, two; installed claude", said.text);
      }
    });

    await t.test("a mistyped --on names what is installed and the package to install", () => {
      const home = join(root, "home-typo");
      mkdirSync(home);
      const said = weef(at1, cleanEnv(home, "/usr/bin:/bin"), work1, "validate", hello1, "--on", "claud");
      assert.equal(said.code, 2, said.text);
      assert.equal(said.error, "this machine has no harness 'claud' for weef: installed claude; bun add -g @weefco/weef-claud", said.text);
    });

    await t.test("harnesses lists the installed adapters, marked as installed, beside those the config sets", () => {
      const home = join(root, "home-listed");
      mkdirSync(home);
      const listed = weef(at1, cleanEnv(home, "/usr/bin:/bin"), work1, "harnesses");
      assert.equal(listed.code, 0, listed.text);
      assert.deepEqual(listed.out.harnesses, { claude: { installed: true } }, listed.text);
      assert.equal(existsSync(join(home, "config.json")), false);
      const solo = join(root, "solo-listed.ts");
      writeFileSync(solo, staticAdapter("solo"));
      const setHome = join(root, "home-listed-set");
      mkdirSync(setHome);
      writeFileSync(join(setHome, "config.json"), JSON.stringify({ harnesses: { solo: { module: solo } } }));
      const both = weef(at1, cleanEnv(setHome, "/usr/bin:/bin"), work1, "harnesses");
      assert.equal(both.code, 0, both.text);
      assert.equal(both.out.harnesses.solo?.module, solo, both.text);
      assert.notEqual(both.out.harnesses.solo?.installed, true, both.text);
      assert.equal(both.out.harnesses.claude?.installed, true, both.text);
    });

    await t.test("an installed adapter that cannot be loaded is refused with why it cannot be loaded", () => {
      const dir = join(at1, "node_modules/@weefco/weef-broken");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({
        name: "@weefco/weef-broken", version: "1.0.0", type: "module", exports: { ".": "./index.ts" }, peerDependencies: { "@weefco/weef": "0.0.0" },
      }));
      writeFileSync(join(dir, "index.ts"), "throw new Error(\"boom in adapter\");\n");
      const home = join(root, "home-broken");
      mkdirSync(home);
      const env = cleanEnv(home, "/usr/bin:/bin");
      for (const args of [["validate", hello1, "--on", "broken"], ["run", hello1, "--on", "broken", "--dry-run"]] as const) {
        const said = weef(at1, env, work1, ...args);
        assert.equal(said.code, 2, `${args.join(" ")}: ${said.text}`);
        assert.match(said.error ?? "", /cannot be loaded.*boom in adapter/u, said.text);
        assert.doesNotMatch(said.error ?? "", /bun add -g/u, said.text);
      }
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
