import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PlatformAdapter, RuntimeAdapter } from "@anomaly/tear/host/system";
import { assert, choice, test, type Choice, type ProcessHost } from "@anomaly/tear/mbt";
import { bareEnv } from "./support/env.ts";
import { processes, sleep } from "./support/procs.ts";

const LAST_STEP = 8;
/** A cadence of a check and the wait of a gate that a person does not answer, in seconds of a moved clock. */
const CADENCE_S = 60;
const CHECK_TIMEOUT_S = 150;
const HOLD_S = 100;
/** The wall of the agent, under the hold of the gate it must run beside. */
const WALL_S = 90;
/** Past every deadline of the run, for a finish that cannot wait a clock out. */
const LATER_S = 200;
/** Under tear's own limit for a call, so a command that hangs is a failed law and not a lost host. */
const PATIENCE_MS = 9000;

const OFFERS = { check: ["go", "stop"], ask: ["yes", "no"], asks: ["yes", "no"] } as const;
const DEFAULT = "no";
type Kind = "work" | "check" | "ask" | "asks";
type Probes = "held" | "fail" | "pass";

type Command =
  | { readonly op: "run"; readonly kind: Kind }
  | { readonly op: "wait" }
  | { readonly op: "release"; readonly gate: string; readonly answer: string }
  | { readonly op: "tick"; readonly s: number; readonly dies: boolean }
  | { readonly op: "set"; readonly down: boolean; readonly probes: Probes }
  | { readonly op: "pair" }
  | { readonly op: "stop" }
  | { readonly op: "kill" }
  | { readonly op: "letGo" };
type Act = Command | { readonly op: "finish" };

type End = { readonly how: "exit" | "killed" | "hung"; readonly code: number | null; readonly out: string; readonly err: string };
type Output = { readonly answer?: string | null; readonly answer_raw?: string; readonly _machine?: true | "auto_release"; readonly last_exit?: number | null; readonly [key: string]: unknown };
type NodeRecord = { readonly status?: string; readonly attempts?: number; readonly error_class?: string; readonly error?: string; readonly output?: Output };
type RunSeen = { readonly id: string; readonly kind: Kind | undefined; readonly status: string; readonly live: boolean; readonly prompts: number; readonly records: Readonly<Record<string, NodeRecord>> };
type Taken = { readonly run: string; readonly gate: string; readonly value: string };
type Snap = {
  readonly runs: readonly RunSeen[];
  readonly said: readonly string[];
  readonly taken: readonly Taken[];
  /** Records that a later look found changed, by run and node. */
  readonly rewritten: readonly string[];
  readonly clockS: number;
  /** The trial's clock when each run was made. */
  readonly launchedS: Readonly<Record<string, number>>;
  readonly wentDown: boolean;
  readonly passed: boolean;
  readonly driverKilled: boolean;
};

const LIVE = ["running", "held", "interrupted"];

/** The check gate's command: it waits for the trial's `exits`, and gives up on a driver that dies under it. */
const PROBE_OF = (dir: string): string => `[ -s ${dir}/exits ] || : > ${dir}/probe.$PPID; until [ -s ${dir}/exits ]; do kill -0 $PPID 2>/dev/null || exit 9; sleep 0.02; done; exit $(cat ${dir}/exits)`;

const GRAPHS = (dir: string): Record<Kind, unknown> => {
  const end = (after: readonly string[], key: string): Record<string, unknown> => ({ id: "end", type: "join", after, keys: { got: key } });
  return {
    work: { name: "work", result: "end", nodes: [
      { id: "work", type: "agent", goal: "answer", timeout: WALL_S, retry: { transient: 1, bounded: 1 } },
      end(["work"], "work.n"),
    ] },
    check: { name: "check", result: "end", nodes: [
      { id: "check", type: "gate", options: OFFERS.check, wait: { until_argv: ["/bin/sh", "-c", PROBE_OF(dir)], every_s: CADENCE_S, timeout_s: CHECK_TIMEOUT_S } },
      end(["check"], "check.answer"),
    ] },
    ask: { name: "ask", result: "end", nodes: [
      { id: "ask", type: "gate", question: "go on?", options: OFFERS.ask, hold_timeout: HOLD_S, default_option: DEFAULT },
      end(["ask"], "ask.answer"),
    ] },
    asks: { name: "asks", result: "end", nodes: [
      { id: "asks", type: "gate", question: "go on?", options: OFFERS.asks, hold_timeout: HOLD_S, default_option: DEFAULT },
      { id: "beside", type: "gate", question: "and this?", options: OFFERS.asks, hold_timeout: HOLD_S, default_option: DEFAULT },
      { id: "late", type: "gate", wait: { wait_s: HOLD_S } },
      { id: "soon", type: "gate", wait: { wait_s: CADENCE_S } },
      end(["asks", "beside", "late", "soon"], "asks.answer"),
    ] },
  };
};

type GateSpec = { readonly offers?: readonly string[]; readonly default?: string; readonly holdS?: number; readonly timerS?: number; readonly check?: boolean };
const GATE_OF: Readonly<Record<string, GateSpec>> = {
  check: { offers: OFFERS.check, check: true },
  ask: { offers: OFFERS.ask, default: DEFAULT, holdS: HOLD_S },
  asks: { offers: OFFERS.asks, default: DEFAULT, holdS: HOLD_S },
  beside: { offers: OFFERS.asks, default: DEFAULT, holdS: HOLD_S },
  late: { timerS: HOLD_S },
  soon: { timerS: CADENCE_S },
};
/** The gates of a run of each kind that a command may answer. */
const ASKS_OF: Readonly<Record<Kind, readonly string[]>> = {
  work: [], check: ["check"], ask: ["ask"], asks: ["asks", "beside"],
};
const OFFERS_OF = (gate: string): readonly string[] => gate === "check" ? OFFERS.check : OFFERS.ask;

class Home {
  readonly dir = mkdtempSync(join(tmpdir(), "weef-wide-"));
  readonly clock = join(this.dir, "clock");
  readonly preload = join(this.dir, "skew.mjs");
  readonly exits = join(this.dir, "exits");
  readonly tape = join(this.dir, "tape.json");
  readonly work = join(this.dir, "work.go");
  readonly said: string[] = [];
  readonly taken: Taken[] = [];
  readonly rewritten: string[] = [];
  readonly launchedS: Record<string, number> = {};
  readonly kept = new Map<string, string>();
  clockS = 0;
  wentDown = false;
  passed = false;
  driverKilled = false;

  constructor() {
    writeFileSync(join(this.dir, "config.json"), JSON.stringify({ harnesses: { scripted: { module: join(import.meta.dirname, "support/scripted-adapter.ts") } }, seats: 0 }));
    const graphs = GRAPHS(this.dir);
    for (const kind of Object.keys(graphs) as readonly Kind[]) writeFileSync(join(this.dir, `${kind}.json`), JSON.stringify(graphs[kind]));
    writeFileSync(this.clock, "0");
    // The clock of every process and the times a file says of itself move by one offset.
    writeFileSync(this.preload, [
      `import fs from "node:fs";`,
      `import { syncBuiltinESMExports } from "node:module";`,
      `const file = ${JSON.stringify(this.clock)};`,
      `const shift = () => Number(fs.readFileSync(file, "utf8"));`,
      `const real = Date.now.bind(Date);`,
      `Date.now = () => real() + shift();`,
      `const stat = fs.statSync;`,
      `fs.statSync = (...args) => { const out = stat(...args); try { out.mtimeMs += shift(); } catch { /* nothing to shift */ } return out; };`,
      `try { syncBuiltinESMExports(); } catch { /* no export table to sync */ }`,
      ``,
    ].join("\n"));
    this.put(this.exits, "");
    this.tapeFor(false);
  }

  /** Replaces a file whole, so a reader sees the old words or the new ones and never none. */
  put(file: string, text: string): void { writeFileSync(`${file}.new`, text); renameSync(`${file}.new`, file); }

  /** The world a trial sets: a provider that fails every prompt, or answers it, and a check that holds, fails or passes. */
  set(down: boolean, probes: Probes): void {
    this.tapeFor(down);
    this.put(this.exits, probes === "pass" ? "0" : probes === "fail" ? "1" : "");
    if (down) this.wentDown = true;
    if (probes === "pass") this.passed = true;
  }
  tapeFor(down: boolean): void {
    const agents = down ? { "*": { error: "Error code: 503 - service unavailable" } } : { "work#0": { answer: { n: 1 }, tool: "true", hold_until_file: this.work } };
    this.put(this.tape, JSON.stringify({ agents }));
  }

  weef(args: readonly string[]): Promise<End> {
    const env = { ...bareEnv(), WEEF_HOME: this.dir, WEEF_SCRIPTED: this.tape, BUN_OPTIONS: `--preload ${this.preload}` };
    return new Promise((done) => {
      const child = spawn(process.execPath, [join(import.meta.dirname, "../src/cli.ts"), ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
      const text = { out: "", err: "" };
      let hung = false;
      const patience = setTimeout(() => { hung = true; child.kill("SIGKILL"); }, PATIENCE_MS);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { text.out += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { text.err += chunk; });
      child.once("close", (code, signal) => { clearTimeout(patience); done({ how: hung ? "hung" : signal === null ? "exit" : "killed", code, ...text }); });
    });
  }

  /** The oldest first. */
  runs(): readonly string[] {
    const root = join(this.dir, "runs");
    const all = (existsSync(root) ? readdirSync(root) : []).filter((id) => !id.endsWith(".new"));
    const madeAt = (id: string): number => statSync(join(root, id)).birthtimeMs;
    return all.sort((one, other) => madeAt(one) - madeAt(other));
  }
  run(): string | undefined { return this.runs().at(-1); }
  drivers(): readonly number[] { const all = this.runs(); return processes((args) => args.includes("drive") && all.some((run) => args.includes(run))); }
  agents(): readonly number[] { return processes((args) => args.some((arg) => arg.startsWith(join(this.dir, "runs")) && arg.includes("/rounds/"))); }

  /** A SIGKILL of whichever driver is going; its round is the next driver's to find or to lose. */
  kill(): void {
    const drivers = this.drivers();
    if (drivers.length > 0) this.driverKilled = true;
    for (const pid of drivers) try { process.kill(pid, "SIGKILL"); } catch { /* It was over by then. */ }
  }

  recordsOf(run: string): Readonly<Record<string, NodeRecord>> {
    const root = join(this.dir, "runs", run, "run/nodes");
    if (!existsSync(root)) return {};
    const records: Record<string, NodeRecord> = {};
    for (const name of readdirSync(root)) {
      if (!name.endsWith(".json")) continue;
      try { records[name.slice(0, -".json".length)] = JSON.parse(readFileSync(join(root, name), "utf8")) as NodeRecord; } catch { /* Not a whole record yet. */ }
    }
    return records;
  }
  /** How many prompts were sent to the agents of a run: one round each. */
  promptsOf(run: string): number {
    const root = join(this.dir, "runs", run, "rounds");
    return existsSync(root) ? readdirSync(root).length : 0;
  }
  /** A record of a node stands once it is recorded. */
  keep(run: string, node: string, record: NodeRecord): void {
    const key = `${run}/${node}`;
    const text = JSON.stringify(record);
    const was = this.kept.get(key);
    if (was === undefined) this.kept.set(key, text);
    else if (was !== text) this.rewritten.push(key);
  }

  async command(act: Command): Promise<End | readonly End[] | undefined> {
    switch (act.op) {
      case "set": this.set(act.down, act.probes); return undefined;
      case "kill": this.kill(); return undefined;
      case "letGo": writeFileSync(this.work, ""); return undefined;
      case "tick": {
        this.clockS += act.s;
        writeFileSync(this.clock, String(this.clockS * 1000));
        if (act.dies) this.kill();
        return await this.weef(["tick"]);
      }
      case "pair": {
        const graph = join(this.dir, "work.json");
        const ends = await Promise.all([this.weef(["run", graph, "--lane-key", "one"]), this.weef(["run", graph, "--lane-key", "one"])]);
        for (const end of ends) this.started(end);
        return ends;
      }
      case "run": return await this.start(act.kind);
      case "release": {
        const run = this.run();
        if (run === undefined) return { how: "exit", code: 3, out: "", err: "no run" };
        const end = await this.weef(["release", run, act.gate, act.answer]);
        this.said.push(act.answer);
        if (end.how === "exit" && end.code === 0) this.taken.push({ run, gate: act.gate, value: act.answer });
        return end;
      }
      default: {
        const run = this.run() ?? "none";
        if (act.op === "wait") return await this.weef(["wait", run, "--timeout", "0.3"]);
        return await this.weef(["stop", run]);
      }
    }
  }

  /** A run may need an approval for the program its check gate runs; the refusal names what to add. */
  async start(kind: Kind): Promise<End> {
    const graph = join(this.dir, `${kind}.json`);
    let end = await this.weef(["run", graph, "--lane-key", "one"]);
    if (kind === "check" && end.how === "exit" && end.code === 2 && end.out !== "") {
      const toAllow = (JSON.parse(end.out) as { readonly toAllow?: string }).toAllow;
      if (toAllow !== undefined) end = await this.weef(["run", graph, "--lane-key", "one", ...toAllow.split(" ")]);
    }
    this.started(end);
    return end;
  }
  started(end: End): void {
    if (end.how !== "exit" || end.code !== 0 || end.out === "") return;
    const said = JSON.parse(end.out) as { readonly run?: string; readonly existing?: boolean };
    if (said.run !== undefined && said.existing !== true) this.launchedS[said.run] = this.clockS;
  }

  /** Does what an owner does with a home in any state, until every run is over and nothing of it is at work. */
  async finish(): Promise<string> {
    writeFileSync(this.work, "");
    this.set(this.wentDown, "pass");
    this.clockS += LATER_S;
    writeFileSync(this.clock, String(this.clockS * 1000));
    if (this.runs().length === 0) return "done";
    // A driver asleep on a deadline keeps the clock it was armed with; one that reads the clock anew finds every one past.
    this.kill();
    const going = await this.weef(["tick"]);
    if (going.how !== "exit" || going.code !== 0) return `tick: ${going.how} ${going.err}${going.out}`;
    for (const run of this.runs()) {
      let status = "";
      for (let tries = 0; tries < 24; tries += 1) {
        const end = await this.weef(["wait", run, "--timeout", "1"]);
        if (end.how !== "exit" || end.out === "") return `wait: ${end.how} ${end.err}`;
        const brief = JSON.parse(end.out) as { readonly status: string; readonly questions?: readonly { readonly gate: string; readonly options?: readonly string[] }[] };
        status = brief.status;
        if (status === "done" || status === "failed" || status === "stopped" || status === "partial") break;
        for (const question of brief.questions ?? []) await this.weef(["release", run, question.gate, question.options?.[0] ?? "yes"]);
      }
      if (status !== "done" && status !== "failed" && status !== "stopped" && status !== "partial") return `it is ${status}`;
    }
    for (let tries = 0; this.drivers().length > 0; tries += 1) {
      if (tries > 60) return "a driver of a run that is over is left";
      await sleep(50);
    }
    for (let tries = 0; this.agents().length > 0 && tries < 20; tries += 1) await sleep(50);
    if (this.agents().length > 0) return "an agent of a run that is over is at work";
    return "done";
  }

  async look(): Promise<Snap> {
    const runs: RunSeen[] = [];
    for (const id of this.runs()) {
      const seen = await this.weef(["status", id]);
      let status = `unreadable: ${seen.err}`;
      let kind: Kind | undefined;
      if (seen.how === "exit" && seen.code === 0 && seen.out !== "") {
        const brief = JSON.parse(seen.out) as { readonly status?: string; readonly name?: string };
        status = brief.status ?? "unreadable";
        if (brief.name === "work" || brief.name === "check" || brief.name === "ask" || brief.name === "asks") kind = brief.name;
      }
      const records = this.recordsOf(id);
      for (const [node, record] of Object.entries(records)) this.keep(id, node, record);
      runs.push({ id, kind, status, live: LIVE.includes(status), prompts: this.promptsOf(id), records });
    }
    return { runs, said: [...this.said], taken: [...this.taken], rewritten: [...this.rewritten], clockS: this.clockS, launchedS: { ...this.launchedS }, wentDown: this.wentDown, passed: this.passed, driverKilled: this.driverKilled };
  }

  close(): void {
    // An agent is a program and what it has started, which is one group.
    for (const pid of [...this.drivers(), ...this.agents().map((leader) => -leader)]) try { process.kill(pid, "SIGKILL"); } catch { /* It was over by then. */ }
    rmSync(this.dir, { recursive: true, force: true });
  }
}

async function perform(home: Home, act: Act): Promise<unknown> {
  return act.op === "finish" ? await home.finish() : await home.command(act);
}

/** A tear host that patches nothing: every act is over when it returns, and the processes it leaves are the thing under test. */
function wideHost(): ProcessHost {
  let home: Home | undefined;
  const opened = (): Home => { if (home === undefined) throw new Error("no trial is open"); return home; };
  const close = async (): Promise<void> => { home?.close(); home = undefined; };
  const noLog = (): ReturnType<RuntimeAdapter["drainDecisions"]> => ({ decisions: [] });
  const platform: PlatformAdapter = {
    nodes: () => [{ name: "weef" }], open: async () => { await close(); home = new Home(); },
    act: async (_, act) => ({ kind: "done", result: await perform(opened(), act as Act) }), observe: async () => await opened().look(),
    close, deliver: async () => {}, quiet: () => true, evict: () => {}, drainOut: () => [], drainEvents: () => [], drainNodes: () => [], drainDecisions: noLog,
  };
  const runtime: RuntimeAdapter = { install: () => {}, begin: () => {}, drainDecisions: noLog, run: async (_, invoke) => ({ done: true, value: await invoke() }), quiet: () => ({ idle: true, nextTimerNs: null }) };
  // `ring2Only` leaves this process the machine's clock: a wait for a real process needs time that passes.
  return { nodes: ["weef"], platform, runtime, ring2Only: true };
}

type Sent = { readonly weef: Act };
const send = (act: Act, weight: number): Choice<Sent> => choice<Sent>({ weef: act }, weight);

/** The work record: its attempts were its prompts, and it ends the way its world says. */
function soundWork(run: RunSeen, record: NodeRecord, waitedS: number, snap: Snap): void {
  if (record.status === undefined) return;
  const says = `run ${run.id} work recorded ${JSON.stringify(record)}`;
  const attempts = record.attempts;
  assert(attempts !== undefined, "attempts-are-prompts", says);
  if (record.error_class === "crashed") {
    assert(record.status === "failed" && snap.driverKilled, "only-a-dead-driver-crashes-it", says);
    return;
  }
  if (record.error_class === "timeout") {
    assert(record.status === "failed", "wall-says-timeout", says);
    assert(/timeout after/u.test(record.error ?? ""), "wall-says-timeout", says);
    assert(waitedS >= WALL_S, "timeout-waits-for-its-wall", says);
    assert(attempts === run.prompts || attempts === run.prompts + 1, "attempts-are-prompts", says);
    return;
  }
  if (record.error_class !== undefined) {
    assert(record.error_class === "transport_exhausted" && record.status === "failed" && snap.wentDown, "only-the-provider-fails-it", says);
    assert(run.prompts >= 2, "first-failure-is-retried", says);
    assert(attempts === run.prompts, "attempts-are-prompts", says);
    return;
  }
  assert(record.status === "done" && record.output?.["n"] === 1, "work-answers-once", says);
  assert(attempts === run.prompts, "attempts-are-prompts", says);
}

/** A gate: answered by a command, or by its deadline, or by a check that passed or ran out. */
function soundGate(run: RunSeen, node: string, spec: GateSpec, record: NodeRecord, waitedS: number, snap: Snap): void {
  if (record.status === undefined) return;
  const output = record.output ?? {};
  const says = `run ${run.id} ${node} recorded ${JSON.stringify(record)}`;
  const mine = snap.taken.filter((one) => one.run === run.id && one.gate === node);
  assert(mine.length <= 1, "one-answer-taken", `${says}; commands answered ${mine.map((one) => one.value).join(", ")}`);
  const raw = output.answer_raw;
  if (raw !== undefined) {
    assert(mine.length === 1 && mine[0]?.value === raw, "taken-answer-stands", says);
    assert(snap.said.includes(raw), "recorded-was-said", says);
    assert((spec.offers ?? []).includes(raw), "recorded-is-an-option", says);
    assert(record.status === "done" && output.answer === raw && output._machine === undefined, "taken-answer-stands", says);
    return;
  }
  if (record.status !== "done") {
    if (spec.check === true) {
      assert(record.status === "failed" && /timed out/u.test(record.error ?? ""), "check-waits-for-its-deadline", says);
      assert(waitedS >= CHECK_TIMEOUT_S, "check-waits-for-its-deadline", says);
    } else {
      assert(mine.length === 0, "taken-answer-stands", says);
    }
    return;
  }
  assert(mine.length === 0, "taken-answer-stands", says);
  if (spec.check === true) {
    assert(output._machine === true && output.answer === "check" && output.last_exit === 0, "check-passed", says);
    assert(snap.passed, "check-passed", says);
    return;
  }
  if (spec.timerS !== undefined) {
    assert(output._machine === true && output.answer === "timer", "nobody-answered-the-others", says);
    assert(waitedS >= spec.timerS, "nobody-answered-the-others", says);
    return;
  }
  assert(output._machine === "auto_release" && output.answer === spec.default, "default-says-so", says);
  assert(waitedS >= (spec.holdS ?? 0), "default-waits-for-its-deadline", says);
}

/** Every record of a run says the world it was in and the clock it was given. */
function sound(run: RunSeen, snap: Snap): void {
  const waitedS = snap.clockS - (snap.launchedS[run.id] ?? snap.clockS);
  for (const [node, record] of Object.entries(run.records)) {
    if (node === "work") { soundWork(run, record, waitedS, snap); continue; }
    const spec = GATE_OF[node];
    if (spec !== undefined) soundGate(run, node, spec, record, waitedS, snap);
  }
}

export default test<Sent>({
  id: "host-wide",
  description: "a failing provider, a wall, gates by deadline and by a check, several gates at once, a moved clock, and a SIGKILL of the driver, in any order, over one weef home",
  maxSteps: LAST_STEP + 1,
  hosts: { weef: wideHost() },
  choices: (w): Choice<Sent>[] => {
    if (w.step > LAST_STEP) return [];
    if (w.step === LAST_STEP) return [send({ op: "finish" }, 1)];
    const { runs } = w.snapshots["weef"] as Snap;
    const run = runs.at(-1);
    const worlds = [
      send({ op: "set", down: true, probes: "held" }, 2), send({ op: "set", down: false, probes: "held" }, 2),
      send({ op: "set", down: false, probes: "fail" }, 2), send({ op: "set", down: false, probes: "pass" }, 2),
    ];
    const starts: Choice<Sent>[] = [
      send({ op: "run", kind: "work" }, 3), send({ op: "run", kind: "check" }, 2),
      send({ op: "run", kind: "ask" }, 2), send({ op: "run", kind: "asks" }, 3),
    ];
    const clock = [
      send({ op: "tick", s: 5, dies: false }, 1), send({ op: "tick", s: CADENCE_S, dies: false }, 1),
      send({ op: "tick", s: 5, dies: true }, 1), send({ op: "tick", s: CADENCE_S, dies: true }, 2),
      send({ op: "tick", s: HOLD_S, dies: true }, 2), send({ op: "tick", s: LATER_S, dies: true }, 2),
    ];
    if (run === undefined) return [...worlds, ...starts, send({ op: "pair" }, 2), ...clock];
    const gates = ASKS_OF[run.kind ?? "work"];
    const asks = run.status === "held" ? 5 : 1;
    const releases = gates.flatMap((gate) => [
      ...OFFERS_OF(gate).map((answer) => send({ op: "release", gate, answer }, asks)),
      send({ op: "release", gate, answer: "maybe" }, 1),
    ]);
    return [
      ...worlds, ...starts, ...clock, ...releases,
      send({ op: "wait" }, 3), send({ op: "kill" }, 1), send({ op: "pair" }, 1),
      ...(run.kind === "work" ? [send({ op: "letGo" }, 3)] : []),
      send({ op: "stop" }, 1),
    ];
  },
  reply: (_, { action }, reply) => {
    const act = action as Act;
    if (act.op === "finish") { assert(reply === "done", "always-finishes", String(reply)); return; }
    if (act.op === "set" || act.op === "kill" || act.op === "letGo") return;
    if (act.op === "pair") {
      const ends = reply as readonly End[];
      const heard = ends.map((end) => `${end.how} ${String(end.code)} ${end.err}${end.out}`).join(" | ");
      assert(ends.length === 2 && ends.every((end) => end.how === "exit" && end.code === 0 && end.out !== ""), "one-gets-through", heard);
      const said = ends.map((end) => JSON.parse(end.out) as { readonly run?: string; readonly existing?: boolean });
      assert(said[0]?.run !== undefined && said[0]?.run === said[1]?.run, "one-gets-through", heard);
      assert(said.filter((one) => one.existing !== true).length <= 1, "one-gets-through", heard);
      return;
    }
    const end = reply as End;
    const heard = `${JSON.stringify(act)} ended ${end.how} ${String(end.code)}: ${end.err}${end.out}`;
    assert(end.how !== "hung", "never-hangs", heard);
    assert(end.how === "exit", "commands-exit", heard);
    if (act.op === "run") {
      const said = end.out !== "" ? JSON.parse(end.out) as { readonly run?: string } : {};
      assert(end.code === 0 && said.run !== undefined, "run-starts", heard);
      return;
    }
    if (act.op === "wait") { assert(end.code === 0 || end.code === 1, "does-what-it-says", heard); return; }
    if (act.op === "tick") { assert(end.code === 0, "does-what-it-says", heard); return; }
    if (act.op === "stop") { assert(end.code === 0 || end.code === 3, "does-what-it-says", heard); return; }
    // `release`: only the options of the gate are taken; anything else is refused, and a closed gate refuses its options too.
    assert(end.code === 0 || end.code === 3, "does-what-it-says", heard);
    if (!OFFERS_OF(act.gate).includes(act.answer)) assert(end.code === 3, "only-its-options", heard);
    if (end.code === 0) assert(OFFERS_OF(act.gate).includes(act.answer), "only-its-options", heard);
  },
  check: (w) => {
    const snap = w.snapshots["weef"] as Snap;
    assert(snap.rewritten.length === 0, "records-stand", snap.rewritten.join("; "));
    const live = snap.runs.filter((run) => run.live);
    assert(live.length <= 1, "one-live-run", live.map((run) => `${run.id} ${run.status}`).join(", "));
    for (const run of snap.runs) {
      assert(!run.status.startsWith("unreadable"), "always-readable", `${run.id} is ${run.status}`);
      sound(run, snap);
    }
  },
});
