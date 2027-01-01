import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PlatformAdapter, RuntimeAdapter } from "@anomaly/tear/host/system";
import { assert, choice, g, generated, test, type Choice, type Gen, type ProcessHost } from "@anomaly/tear/mbt";
import { view, type Run } from "@weefco/weef-core";
import { killGroup, startOf } from "../src/processes.ts";
import { bareEnv } from "./support/env.ts";
import { rowsIn } from "./support/left-adapter.ts";
import { processes, sleep } from "./support/procs.ts";

const LAST_STEP = 8;
/** Past the last commit that one process makes here, so a death can land on each of them or on none. */
const COMMITS = 9;
/** Under tear's own limit for a call, so a command that hangs is a failed law and not a lost host. */
const PATIENCE_MS = 9000;

const AGENTS = ["before", "after"] as const;
const GRAPH = {
  name: "order", result: "after",
  nodes: [
    { id: "before", type: "agent", goal: "answer" },
    { id: "gate", type: "gate", question: "go on?", options: ["yes", "no"], after: ["before"] },
    { id: "after", type: "agent", goal: "answer", after: ["gate"] },
  ],
};
/** It works beside them in some runs, so that one goes on when a step of it was killed. */
const BESIDE = "beside";
/** More restarts than a trial has steps is what core allows by default for an agent that is lost; here none is, it outlives its driver. */
const SCRIPT = Object.fromEntries([...AGENTS, BESIDE].map((id) => [`${id}#0`, { says: { n: id }, waitsFor: id, leaves: 1 }]));

/** How the session of the owner is to be had. At first it is gone. */
const CHAT = ["idle", "busy", "gone", "slow"] as const;
const OVER = ["done", "stopped", "failed"];

type Dies = { readonly dies?: { readonly at: number; readonly after: boolean } };
type Command = ({ readonly op: "run"; readonly beside?: true } | { readonly op: "wait" | "inbox" | "stop" | "steer" } | { readonly op: "release"; readonly option: "yes" | "no" | "perhaps" } | { readonly op: "cut"; readonly agent: (typeof AGENTS)[number] }) & Dies;
type Act = Command | { readonly op: "kill" | "finish" } | { readonly op: "letGo"; readonly agent: (typeof AGENTS)[number] } | { readonly op: "chat"; readonly is: (typeof CHAT)[number] };

type End = { readonly how: "exit" | "killed" | "hung"; readonly code: number | null; readonly out: string; readonly err: string; /** What was at work once `stop` or `kill` was through: agents, and what agents had left in the background. */ readonly left?: number };
type Snap = {
  readonly run: string | undefined;
  /** How often each agent of each run was started. */
  readonly starts: Readonly<Record<string, number>>;
  readonly heard: Readonly<Record<string, number>>;
  /** Somebody died who may have been telling the owner something, so that may be told again. */
  readonly tellerDied: boolean;
  readonly taken: readonly string[];
  readonly gate: string | undefined;
  readonly status: string | undefined;
  /** What a law found broken, by what it is. */
  readonly broken: readonly string[];
};

/** How much news of the run in `dir` its owner has not been told: a run that was stopped tells nobody. */
function unsent(dir: string): number {
  const file = join(dir, "run.sqlite");
  if (!existsSync(file)) return 0;
  const db = new DatabaseSync(file, { timeout: 10_000 });
  try {
    const row = db.prepare("SELECT document FROM run").get();
    if (row === undefined) return 0;
    const seen = view(JSON.parse(String(row["document"])) as Run);
    const notices = seen.state === "over" && seen.verdict === "stopped" ? [] : seen.notices;
    const sent = new Set(db.prepare("SELECT notice FROM sent").all().map((one) => String(one["notice"])));
    return notices.filter(({ id }) => !sent.has(id)).length;
  } finally {
    db.close();
  }
}

class Home {
  readonly dir = mkdtempSync(join(tmpdir(), "weef-order-"));
  readonly script = join(this.dir, "script.json");
  readonly told: string[] = [];
  readonly taken: string[] = [];
  /** The texts that an agent has or is to get, by what `steer` said. */
  readonly texts: string[] = [];
  /** The texts of steers that were killed: each may or may not have been kept, and is read at most once. */
  readonly killed: string[] = [];
  /** How many steers have been sent, so that each has words of its own whatever came of it. */
  steers = 0;
  readonly broken: string[] = [];
  tellerDied = false;

  constructor() {
    writeFileSync(join(this.dir, "config.json"), JSON.stringify({ harnesses: { talker: { module: join(import.meta.dirname, "support/left-adapter.ts") } }, seats: 0 }));
    writeFileSync(this.script, JSON.stringify(SCRIPT));
    writeFileSync(join(this.dir, "graph.json"), JSON.stringify(GRAPH));
    writeFileSync(join(this.dir, "beside.json"), JSON.stringify({ ...GRAPH, nodes: [...GRAPH.nodes, { id: BESIDE, type: "agent", goal: "answer" }] }));
  }

  weef(args: readonly string[], { dies }: Dies = {}): Promise<End> {
    const env = {
      ...bareEnv(), WEEF_HOME: this.dir, WEEF_STANDIN: this.script, TALKER_HOME: this.dir,
      // What the owner of a run has looked at is no news to him any more, so somebody else looks here and `inbox` has to tell it all.
      TALKER_SESSION: args[0] === "wait" || args[0] === "status" ? "another" : "me",
      ...(dies === undefined ? {} : { BUN_OPTIONS: `--preload ${join(import.meta.dirname, "support/die-at-commit.mjs")}`, WEEF_DIE_AT: String(dies.at), WEEF_DIE_AFTER: dies.after ? "1" : "0", ...(args[0] === "kill" ? { WEEF_DIED: join(this.dir, "died") } : {}) }),
    };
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

  /** The oldest first. There is a second one when `run` came after the first was over. */
  runs(): readonly string[] {
    const root = join(this.dir, "runs");
    const all = (existsSync(root) ? readdirSync(root) : []).filter((id) => !id.endsWith(".new"));
    const madeAt = (id: string): number => statSync(join(root, id)).birthtimeMs;
    return all.sort((one, other) => madeAt(one) - madeAt(other));
  }
  /** The run that the commands are about. */
  run(): string | undefined { return this.runs()[0]; }
  drivers(): readonly number[] { const all = this.runs(); return processes((args) => args.includes("drive") && all.some((run) => args.includes(run))); }
  agents(): readonly number[] { return processes((args) => args.some((arg) => arg.startsWith(join(this.dir, "runs")) && arg.includes("/rounds/"))); }

  /** What the agents of a run left in the background that is at work, or that of one of them. */
  left(run: string | undefined, agent?: string): readonly { readonly key: string; readonly pid: number }[] {
    return rowsIn(this.dir).filter((row) => row.run === run && (agent === undefined || row.key === `${agent}#0`) && startOf(row.pid) !== undefined);
  }

  lines<T>(name: string): readonly T[] {
    const file = join(this.dir, name);
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as T) : [];
  }
  /** How often the owner was told each thing, by `inbox` or as a prompt to his session. */
  heard(): Readonly<Record<string, number>> {
    const times: Record<string, number> = {};
    for (const text of [...this.told, ...this.lines<{ readonly text: string }>("heard").map((one) => one.text)]) {
      for (const news of text.split(/(?=News of run )/u)) {
        const run = /^News of run ".*" \((\S+)\)/u.exec(news)?.[1];
        // Each piece begins after an empty line, and that of the end names the steps that failed once more.
        for (const [what] of news.matchAll(/(?<=\n\n)(?:Gate gate asks|Step \S+ failed|The run is over)/gu)) times[`${String(run)} ${what}`] = (times[`${String(run)} ${what}`] ?? 0) + 1;
      }
    }
    return times;
  }
  /** Whether the mark stands at the mailbox: what a session looks for before it asks for its news. */
  marked(): boolean {
    const dir = join(this.dir, "mail");
    return existsSync(dir) && readdirSync(dir).some((name) => !name.endsWith(".telling"));
  }
  /** What the agent of the step `after` has read, in its prompt or in its turn. */
  read(): string { return [...this.lines<{ readonly key: string; readonly prompt: string }>("script.json.log").filter(({ key }) => key === "after#0").map(({ prompt }) => prompt), ...this.lines<{ readonly text: string }>("steered").map(({ text }) => text)].join("\n"); }

  async command(act: Command): Promise<End> {
    const run = this.run() ?? "none";
    const text = `TEXT-${String(this.steers)}.`;
    if (act.op === "steer") this.steers += 1;
    if (act.dies !== undefined) this.tellerDied = true;
    // The driver that dies is to be the one that carries it out, and the next one goes on.
    if (act.op === "cut" && act.dies !== undefined) for (const pid of this.drivers()) try { process.kill(pid, "SIGKILL"); } catch { /* It was over by then. */ }
    rmSync(join(this.dir, "died"), { force: true });
    const args = act.op === "steer" ? ["steer", run, "after", text] : act.op === "release" ? ["release", run, "gate", act.option] : act.op === "cut" ? ["kill", run, act.agent] : act.op === "run" ? ["run", join(this.dir, act.beside ? "beside.json" : "graph.json"), "--lane-key", "one"]
      : act.op === "wait" ? ["wait", run, "--timeout", "0.3"] : act.op === "stop" ? ["stop", run] : ["inbox"];
    const end = await this.weef(args, act);
    // An inbox that exits cleanly leaves the news it could not tell with a mark for the next look.
    if (act.op === "inbox" && end.how === "exit" && end.code === 0 && !this.marked() && this.runs().some((run) => unsent(join(this.dir, "runs", run)) > 0)) {
      this.broken.push("an inbox left news untold with no mark at the mailbox");
    }
    if (act.op === "release" && end.how === "exit" && end.code === 0) this.taken.push(act.option);
    // One that an agent at work has missed is kept for a next prompt, which may never come.
    if (act.op === "steer" && end.code === 0 && !("missed" in JSON.parse(end.out))) this.texts.push(text);
    if (act.op === "steer" && end.how === "killed") this.killed.push(text);
    if (act.op === "stop" && end.how === "exit") return { ...end, left: this.agents().length + this.left(run).length };
    if (act.op === "cut" && end.how === "exit") return { ...end, left: this.left(run, act.agent).length };
    if (act.op === "inbox" && end.out !== "") this.told.push((JSON.parse(end.out) as { readonly text: string }).text);
    return end;
  }

  /** What an owner does with a home in any state: let the agents go, start the run, answer its question, and hear how it ended. */
  async finish(): Promise<string> {
    for (const id of [...AGENTS, BESIDE]) writeFileSync(join(this.dir, `${id}.go`), "");
    if (this.run() === undefined) {
      const { code, how, out, err } = await this.command({ op: "run" });
      if (code !== 0) return `run: ${how} ${err}${out}`;
    }
    for (const run of this.runs()) {
      let [status, steps]: [string, Readonly<Record<string, { readonly errorClass?: string }>>] = ["", {}];
      for (let tries = 0; tries < 4 && !OVER.includes(status); tries += 1) {
        const end = await this.weef(["wait", run, "--timeout", "6"]);
        if (end.how !== "exit" || end.out === "") return `wait: ${end.how} ${end.err}`;
        ({ status, steps } = JSON.parse(end.out) as { readonly status: string; readonly steps: typeof steps });
        if (status === "held") await this.weef(["release", run, "gate", "yes"]);
      }
      const isCut = (key: string): boolean => status === "stopped" || steps[key.replace("#0", "")]?.errorClass === "killed";
      if (!OVER.includes(status) || (status === "failed" && !AGENTS.some(isCut))) return `it is ${status}`;
      // What an agent left that ended by itself is its owner's.
      const wrong = rowsIn(this.dir).find((row) => row.run === run && isCut(row.key) === (startOf(row.pid) !== undefined));
      if (wrong !== undefined) return `what ${wrong.key} left ${isCut(wrong.key) ? "is at work" : "is gone"}, and the run is ${status}`;
      if (status === "stopped") continue;
      // While its driver tells the session, `inbox` leaves that to it.
      for (let tries = 0; !(`${run} The run is over` in this.heard()); tries += 1) {
        const { out, err } = await this.command({ op: "inbox" });
        if (tries > 20) return `its owner never heard of the end: ${JSON.stringify(this.heard())}, and the last inbox said ${err}${out}`;
        await sleep(50);
      }
      // Only the first run was given texts.
      const read = run === this.run() ? this.read() : undefined;
      const unread = read === undefined || status === "failed" ? undefined : this.texts.find((text) => read.split(text).length !== 2);
      if (unread !== undefined) return `${unread} was not read once: ${String(read)}`;
      const twice = read === undefined ? undefined : this.killed.find((text) => read.split(text).length > 2);
      if (twice !== undefined) return `${twice} was read more than once: ${String(read)}`;
    }
    // A run is over when nothing of it is at work. Only its driver may need a moment to leave.
    if (this.agents().length > 0) return "an agent of a run that is over is at work";
    for (let tries = 0; this.drivers().length > 0; tries += 1) {
      if (tries > 60) return "a driver of a run that is over is left";
      await sleep(50);
    }
    return "done";
  }

  async look(): Promise<Snap> {
    const run = this.run();
    const log = `${this.script}.log`;
    const starts: Record<string, number> = {};
    // The log is there a moment before its first line is.
    for (const line of existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line !== "") : []) {
      const { key, run: of } = JSON.parse(line) as { readonly key: string; readonly run: string };
      starts[`${of} ${key}`] = (starts[`${of} ${key}`] ?? 0) + 1;
    }
    const seen = run === undefined ? undefined : await this.weef(["status", run]);
    const status = seen === undefined ? undefined : seen.code === 0 ? (JSON.parse(seen.out) as { readonly status: string }).status : `unreadable: ${seen.err}`;
    const record = run === undefined ? undefined : join(this.dir, "runs", run, "run/nodes/gate.json");
    const gate = record !== undefined && existsSync(record) ? (JSON.parse(readFileSync(record, "utf8")) as { readonly output?: { readonly answer?: string } }).output?.answer : undefined;
    return { run, starts, heard: this.heard(), tellerDied: this.tellerDied, taken: [...this.taken], gate, status, broken: [...this.broken] };
  }

  close(): void {
    for (const { pid } of rowsIn(this.dir)) killGroup(pid);
    // An agent is a program and what it has started, which is one group.
    for (const pid of [...this.drivers(), ...this.agents().map((leader) => -leader)]) try { process.kill(pid, "SIGKILL"); } catch { /* It was over by then. */ }
    rmSync(this.dir, { recursive: true, force: true });
  }
}

async function perform(home: Home, act: Act): Promise<unknown> {
  switch (act.op) {
    case "chat": {
      const chat = join(home.dir, "chat-me");
      return act.is === "gone" ? rmSync(chat, { force: true }) : writeFileSync(chat, act.is);
    }
    case "kill":
      home.tellerDied = true;
      for (const pid of home.drivers()) try { process.kill(pid, "SIGKILL"); } catch { /* It was over by then. */ }
      return undefined;
    case "letGo": return writeFileSync(join(home.dir, `${act.agent}.go`), "");
    case "finish": return home.finish();
    default: return home.command(act);
  }
}

/** A tear host that patches nothing: every act is over when it returns, and the processes it leaves are the thing under test. */
function homeHost(): ProcessHost {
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
const sendDying = (command: Command, weight: number, last = COMMITS): Choice<Sent> => generated<Sent>(`${command.op} dying`,
  g.object({ weef: g.object({ ...command, dies: g.object({ at: g.int(1, last), after: g.bool() }) }) as Gen<Act> }), weight);

export default test<Sent>({
  id: "host-order",
  description: "run, wait, release, steer, stop, kill, inbox, a session that comes and goes, and a SIGKILL at any commit, in any order, over one weef home",
  maxSteps: LAST_STEP + 1,
  hosts: { weef: homeHost() },
  choices: (w): Choice<Sent>[] => {
    if (w.step > LAST_STEP) return [];
    if (w.step === LAST_STEP) return [send({ op: "finish" }, 1)];
    const { run, status, starts } = w.snapshots["weef"] as Snap;
    /** Most is to be found in a run that is not over by the end of one step. */
    const goesOn = `${String(run)} ${BESIDE}#0` in starts;
    const chats = [send({ op: "chat", is: "idle" }, 2), send({ op: "chat", is: "busy" }, 1), send({ op: "chat", is: "gone" }, 1), send({ op: "chat", is: "slow" }, 6)];
    if (run === undefined) return [...chats, send({ op: "run" }, 3), send({ op: "run", beside: true }, 3), sendDying({ op: "run" }, 4), send({ op: "inbox" }, 1)];
    const asks = status === "held" ? 6 : 1;
    return [
      ...chats, send({ op: "steer" }, 3), sendDying({ op: "steer" }, 1),
      send({ op: "run" }, 1), send({ op: "wait" }, 2), sendDying({ op: "wait" }, 3), send({ op: "inbox" }, 5), sendDying({ op: "inbox" }, 1), send({ op: "kill" }, 2),
      send({ op: "release", option: "yes" }, asks), send({ op: "release", option: "no" }, 1), send({ op: "release", option: "perhaps" }, 1), sendDying({ op: "release", option: "yes" }, asks),
      send({ op: "letGo", agent: "before" }, 4), send({ op: "letGo", agent: "after" }, 2), send({ op: "stop" }, 1), sendDying({ op: "stop" }, 2),
      ...AGENTS.flatMap((agent) => [send({ op: "cut", agent }, 1), sendDying({ op: "cut", agent }, goesOn ? 8 : 1, 3)]),
    ];
  },
  reply: (_, { action }, reply) => {
    const act = action as Act;
    if (act.op === "finish") assert(reply === "done", "always-finishes", String(reply));
    if (act.op === "kill" || act.op === "letGo" || act.op === "chat" || act.op === "finish") return;
    const isDying = "dies" in act;
    const { how, code, out, err, left } = reply as End;
    const heard = `${act.op} ended ${how} ${String(code)}: ${err}${out}`;
    assert(how !== "hung", "never-hangs", heard);
    if (how === "killed") assert(isDying, "dies-only-when-killed", heard);
    if (how !== "exit") return;
    // 4 is a run whose every driver was killed, and 1 of `wait` one that did not end well.
    assert(code === 0 || (act.op === "wait" && code === 1 && /"status": "(?:stopped|failed)"/u.test(out)) || (["release", "stop", "steer", "cut"].includes(act.op) && code === 3) || (act.op !== "run" && code === 4 && isDying), "does-what-it-says", heard);
    if ((act.op === "stop" || act.op === "cut") && code === 0) assert(left === 0, "a-stopped-run-is-quiet", `${String(left)} are at work: ${heard}`);
    if (act.op === "release" && act.option === "perhaps") assert(code === 3, "only-its-options", heard);
  },
  check: (w) => {
    const { starts, heard, tellerDied, taken, gate, status, broken } = w.snapshots["weef"] as Snap;
    assert(!(status ?? "").startsWith("unreadable"), "always-readable", String(status));
    assert(broken.length === 0, "the-mark-stands", broken.join("; "));
    for (const [key, times] of Object.entries(starts)) assert(times === 1, "an-agent-starts-once", `${key} was started ${String(times)} times`);
    if (!tellerDied) for (const [id, times] of Object.entries(heard)) assert(times === 1, "news-is-told-once", `${id} was told ${String(times)} times`);
    assert(taken.length <= 1, "one-answer-is-taken", taken.join());
    if (gate !== undefined && taken[0] !== undefined) assert(gate === taken[0], "the-answer-taken-is-kept", `took ${taken.join()}, kept ${gate}`);
  },
});
