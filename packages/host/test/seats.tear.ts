import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Prompt, PromptLaunch, Want } from "@weefco/weef-core";
import { seatOf, seatsOf, type Pool } from "../src/seats.ts";

/** How many agents of all runs may work at once. */
const CAP = 2;
const LAUNCH: PromptLaunch = { prompt: "do it", model: { provider: "tear", modelId: "tear" }, workDir: "/work", wallS: 60, transientRetries: 0, boundedRetries: 0 };
const promptOf = ({ key }: { readonly key: string }): Prompt => ({ id: `${key}#0/1`, key, text: LAUNCH.prompt, launch: LAUNCH });

type AgentState = "wait" | "work" | "done" | "dead";
type Agent = { readonly key: string; state: AgentState; sinceMs: number; back: boolean };
type RunState = { readonly name: string; readonly dir: string; readonly lender: string | undefined; readonly agents: Agent[]; db?: DatabaseSync | undefined };

type Act =
  | { readonly op: "wake"; readonly run: string }
  | { readonly op: "crash"; readonly run: string }
  | { readonly op: "kill"; readonly run: string; readonly key: string }
  | { readonly op: "finish"; readonly run: string; readonly key: string }
  | { readonly op: "ask"; readonly run: string; readonly key: string }
  | { readonly op: "tick" };
type Snap = { readonly runs: Readonly<Record<string, { readonly driver: boolean; readonly agents: Readonly<Record<string, AgentState>> }>>; readonly broken: readonly string[] };

class Machine {
  readonly home: string;
  readonly runs: RunState[] = [];
  readonly broken: string[] = [];

  /** Every new wait starts strictly later than the one before it, so who waited longer is never a tie. */
  lastSince = Date.now();

  constructor(home: string) {
    this.home = home;
    const one = this.addRun("one", ["o1", "o2"], undefined);
    this.addRun("two", ["t1", "t2"], undefined);
    this.addRun("inner", ["i1"], seatOf(one.dir, "o1"));
  }

  addRun(name: string, keys: readonly string[], lender: string | undefined): RunState {
    const dir = join(this.home, "runs", name);
    mkdirSync(join(dir, "rounds"), { recursive: true });
    const run: RunState = { name, dir, lender, agents: keys.map((key) => { this.lastSince = Math.max(Date.now(), this.lastSince + 1); return { key, state: "wait", sinceMs: this.lastSince, back: false }; }) };
    this.runs.push(run);
    return run;
  }

  run(name: string): RunState {
    const run = this.runs.find((one) => one.name === name);
    if (run === undefined) throw new Error(`no run ${name}`);
    return run;
  }

  roundOf(run: RunState, key: string): string {
    return join(run.dir, "rounds", encodeURIComponent(`${key}#0/1`));
  }

  /** The seats that live agents hold: an agent at work holds the seat of its run and key. */
  held(): ReadonlySet<string> {
    return new Set(this.runs.flatMap((run) => run.agents.flatMap((agent) => agent.state === "work" ? [seatOf(run.dir, agent.key)] : [])));
  }

  /** Gives the run a driver: one process that holds its driver lock. */
  drive(run: RunState): void {
    if (run.db !== undefined) return;
    const db = new DatabaseSync(join(run.dir, "driver.sqlite"), { timeout: 0 });
    db.exec("BEGIN EXCLUSIVE");
    run.db = db;
  }

  /** Starts the round of an agent: its folder has a prompt it was sent a moment ago, so `roundLives` finds it alive. */
  start(run: RunState, agent: Agent): void {
    const round = this.roundOf(run, agent.key);
    mkdirSync(round, { recursive: true });
    rmSync(join(round, "pid"), { force: true });
    this.keep(run, agent);
    agent.state = "work";
  }

  /** No process of a round was seen here: a round that was sent a moment ago counts as alive until it says which it is. */
  keep(run: RunState, agent: Agent): void {
    const file = join(this.roundOf(run, agent.key), "prompt.json");
    const now = new Date();
    try {
      utimesSync(file, now, now);
    } catch {
      writeFileSync(file, "{}");
    }
  }

  /** The clock of the machine moved: a round that was sent longer ago than a round may take to say which process it is, is gone. */
  refresh(): void {
    for (const run of this.runs) for (const agent of run.agents) if (agent.state === "work") this.keep(run, agent);
  }

  stop(agent: Agent, state: AgentState): void {
    agent.state = state;
  }

  /** A second passes for the pool, which looks for the dead no more often than that. */
  later(): void {
    const file = join(this.home, "seats.sqlite");
    if (!existsSync(file)) return;
    const db = new DatabaseSync(file);
    try {
      db.exec("UPDATE pool SET looked = 0");
    } finally {
      db.close();
    }
  }

  /** One driver asks the pool for the seats of its run and starts the rounds of the agents that get one. */
  wake(name: string): void {
    const run = this.run(name);
    this.drive(run);
    const working = run.agents.filter(({ state }) => state === "work");
    // One that asks again after it had a seat goes ahead of those waiting for their first seat.
    const returning = run.agents.filter(({ state, back }) => state === "wait" && back);
    const waiting = run.agents.filter(({ state, back }) => state === "wait" && !back);
    const pool: Pool = {
      dir: run.dir, roundDir: (id) => join(run.dir, "rounds", encodeURIComponent(id)),
      lender: run.lender, cap: () => CAP, paceMs: 0,
    };
    const wantOf = (atWork: readonly Agent[], rest: readonly Agent[]): Want => ({
      prompts: atWork.map(promptOf),
      waiting: [],
      queued: rest.map(({ key, sinceMs }) => ({ key, sinceMs })),
      probes: [], gates: [], held: false, records: {}, files: [],
    });
    const holdersBefore = this.held();
    const ask = seatsOf(pool);
    // Another run is there while its driver is, and the pool does not take a seat from a run that is driven.
    const there = (r: RunState): boolean => r.db !== undefined || r.agents.some(({ state }) => state === "work");
    const othersGone = this.runs.every((other) => other === run || !there(other));
    let atWork = [...working, ...returning];
    let rest = waiting;
    let got = ask(wantOf(atWork, rest));
    if (othersGone && returning.length + waiting.length > 0) {
      this.later();
      got = ask(wantOf(atWork, rest));
    }
    // A granted seat is a prompt of the run by the next time it asks, so the pool knows its round even when the driver dies.
    for (let given = rest.filter(({ key }) => got.includes(key)); given.length > 0; given = rest.filter(({ key }) => got.includes(key))) {
      const had = got;
      atWork = [...atWork, ...given];
      rest = rest.filter((agent) => !given.includes(agent));
      got = ask(wantOf(atWork, rest));
      for (const key of had) if (!got.includes(key)) this.broken.push(`${key} lost the seat it was granted`);
    }
    const borrowed = (agent: Agent): boolean => run.lender !== undefined && holdersBefore.has(run.lender) && got.includes(agent.key);

    // A run inside a run never waits for its own parent: the seat of an agent at work is there for the run that it started.
    if (run.lender !== undefined && holdersBefore.has(run.lender) && got.length === 0 && returning.length + waiting.length > 0) this.broken.push(`${name} waits while the agent that started it is at work`);
    for (const agent of working) if (!got.includes(agent.key)) this.broken.push(`${agent.key} at work lost its seat`);
    for (const key of got) {
      const agent = run.agents.find((one) => one.key === key);
      if (agent === undefined || agent.state === "done" || agent.state === "dead") this.broken.push(`${key} was given a seat and does not want one`);
      else if (agent.state === "wait") this.start(run, agent);
    }
    // Nobody overtakes one that has waited longer for its first seat, unless a lender's seat seats it.
    const granted = waiting.filter((agent) => got.includes(agent.key) && !borrowed(agent));
    for (const winner of granted) {
      for (const other of waiting) {
        if (other === winner || got.includes(other.key) || borrowed(other)) continue;
        if (other.sinceMs < winner.sinceMs) this.broken.push(`${winner.key} was seated before ${other.key}, which had waited longer`);
      }
    }
    // Once everybody else is gone, each one that waits gets a seat.
    if (othersGone && run.agents.some(({ state }) => state === "wait")) this.broken.push(`${name} still has an agent waiting with nobody else there`);
    // At most `cap` seats are held by those alive, and a lent seat counts once.
    const held = this.held();
    const lent = new Set<string>();
    for (const r of this.runs) if (r.lender !== undefined && held.has(r.lender)) for (const agent of r.agents) if (agent.state === "work") lent.add(r.lender);
    if (held.size - lent.size > CAP) this.broken.push(`${String(held.size - lent.size)} seats are held by live agents, over ${String(CAP)}`);
  }

  crash(name: string): void {
    const run = this.run(name);
    run.db?.close();
    run.db = undefined;
  }

  kill(name: string, key: string): void {
    const run = this.run(name);
    const agent = run.agents.find((one) => one.key === key);
    if (agent !== undefined && (agent.state === "work" || agent.state === "wait")) {
      rmSync(join(this.roundOf(run, key), "prompt.json"), { force: true });
      this.stop(agent, "dead");
    }
  }

  finish(name: string, key: string): void {
    const run = this.run(name);
    const agent = run.agents.find((one) => one.key === key);
    if (agent?.state === "work") {
      rmSync(join(this.roundOf(run, key), "prompt.json"), { force: true });
      this.stop(agent, "done");
    }
  }

  ask(name: string, key: string): void {
    const agent = this.run(name).agents.find((one) => one.key === key);
    if (agent !== undefined && (agent.state === "done" || agent.state === "dead")) {
      agent.state = "wait";
      agent.back = true;
      this.lastSince = Math.max(Date.now(), this.lastSince + 1);
      agent.sinceMs = this.lastSince;
    }
  }

  snap(): Snap {
    return {
      runs: Object.fromEntries(this.runs.map((run) => [run.name, {
        driver: run.db !== undefined, agents: Object.fromEntries(run.agents.map((agent) => [agent.key, agent.state])),
      }])),
      broken: [...this.broken],
    };
  }

  close(): void {
    for (const run of this.runs) run.db?.close();
    rmSync(this.home, { recursive: true, force: true });
  }
}

function machine() {
  return host<Machine, Act, null, Snap>({
    open: () => {
      // In memory where the machine has that: what is tested here is who gets a seat, and most of the time went into disk syncs.
    const home = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "weef-seats-tear-"));
      mkdirSync(join(home, "runs"), { recursive: true });
      process.env["WEEF_HOME"] = home;
      return new Machine(home);
    },
    act: (app, act) => {
      app.refresh();
      if (act.op === "wake") app.wake(act.run);
      else if (act.op === "crash") app.crash(act.run);
      else if (act.op === "kill") app.kill(act.run, act.key);
      else if (act.op === "finish") app.finish(act.run, act.key);
      else if (act.op === "ask") app.ask(act.run, act.key);
      else app.later();
      return null;
    },
    observe: (app) => app.snap(),
    close: (app) => { app.close(); },
  });
}

export default test<Act, undefined, { machine: ReturnType<typeof machine> }>({
  id: "host-seats",
  description: "runs that share too few seats, with waiters, holders that die, drivers that die and the clock, in any order",
  maxSteps: 30,
  hosts: { machine: machine() },
  choices: (w): Choice<Act>[] => {
    const { runs } = w.snapshots.machine;
    const acts: Choice<Act>[] = [
      ...Object.keys(runs).map((run) => choice<Act>({ op: "wake", run }, 30)),
      choice<Act>({ op: "tick" }, 4),
    ];
    for (const [run, state] of Object.entries(runs)) {
      if (state.driver) acts.push(choice<Act>({ op: "crash", run }, 4));
      for (const [key, agent] of Object.entries(state.agents)) {
        if (agent === "work" || agent === "wait") acts.push(choice<Act>({ op: "kill", run, key }, 5));
        if (agent === "work") acts.push(choice<Act>({ op: "finish", run, key }, 6));
        if (agent === "done" || agent === "dead") acts.push(choice<Act>({ op: "ask", run, key }, 5));
      }
    }
    return acts;
  },
  act: (w, act) => { w.hosts.machine.send(act); },
  check: (w) => {
    assert(w.snapshots.machine.broken.length === 0, "the-laws-hold", w.snapshots.machine.broken.join("; "));
  },
});
