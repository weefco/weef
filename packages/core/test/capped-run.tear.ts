import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import type { NodeRecord, Settled } from "../src/engine/state.ts";
import type { JsonObject } from "../src/grammar/types.ts";
import { trace, want, type Run } from "../src/index.ts";
import { answered, checkRun, DIED, nodeOf, RunHost, type RunFacts } from "./support/run-host.ts";
import { typedGraph } from "./support/simulate.ts";

/** `costly` spends past the cap, so the steps behind it are refused; under a cap of the fan it costs nothing and one
 *  item of the fan is enough to refuse the next. */
type Scope = "step" | "run" | "fan";
const graphOf = (scope: Scope): JsonObject => ({
  name: `capped-run-${scope}`,
  ...(scope === "run" ? { budget: { tokens: 500 } } : {}),
  nodes: [
    { id: "costly", type: "agent", goal: "spend" },
    ...["refused", "caught"].map((id) => ({
      id, type: "agent", goal: "answer", after: ["costly"], ...(id === "caught" && scope !== "fan" ? { on_fail: "skip" } : {}), ...(scope === "step" ? { budget: { tokens: 500 } } : {}),
    })),
    { id: "slow", type: "agent", goal: "answer" },
    { id: "behind", type: "agent", goal: "answer", after: ["slow"] },
    { id: "question", type: "gate", question: "go on?", options: ["yes"], hold_timeout: 1, default_option: "yes", after: ["slow"] },
    { id: "fan", type: "agent", fanout: { goal: "do {item}", items: ["p", "q", "r"], quorum_mode: "all" }, ...(scope === "fan" ? { budget: { tokens: 500 } } : {}) },
    { id: "timer", type: "gate", wait: { wait_s: 4 } },
    { id: "late", type: "gate", wait: { wait_s: 1 }, after: ["fan"] },
    { id: "post", type: "agent", goal: "clean up" },
  ],
  on_exit: "post",
});
const ending = (scope: Scope, key: string): Settled =>
  ({ ...answered(key), ...(nodeOf(key) === (scope === "fan" ? "fan" : "costly") ? { spend: 900 } : {}) });

type Act =
  | { readonly op: "end"; readonly key: string; readonly how: "done" | "failed" }
  | { readonly op: "wake" }
  | { readonly op: "die" }
  | { readonly op: "tick" };
type Snap = RunFacts & {
  readonly records: Readonly<Record<string, NodeRecord>>;
  /** Every child, agents and gates, as the store that first held a refusal left them. */
  readonly atRefusal: readonly string[] | undefined;
  /** Every child that had started before the wake that first stored a refused item of the fan, or one that spent the cap. */
  readonly atItemRefusal: readonly string[] | undefined;
  /** The items of the fan that answered. */
  readonly answers: readonly string[];
  readonly killed: readonly string[];
  /** The agents that have started and have no record in the store. */
  readonly unrecorded: readonly string[];
  /** What a person is shown of a run that is over. */
  readonly shown: { readonly verdict: string; readonly exit: string; readonly neverLaunched: readonly string[] } | undefined;
};
type App = { readonly run: RunHost; readonly answers: string[]; atRefusal: readonly string[] | undefined; atItemRefusal: readonly string[] | undefined; closes: string | undefined };

const recordsOf = (run: RunHost): Snap["records"] => run.checkpoint.records as Snap["records"];
const refusals = (records: Snap["records"]): string[] =>
  Object.entries(records).flatMap(([id, record]) => "errorClass" in record && record.errorClass === "budget_exhausted" ? [id] : []);

function shownOf({ stored, verdict }: RunHost): Snap["shown"] {
  if (stored === undefined || verdict === undefined) return undefined;
  const run = JSON.parse(stored) as Run;
  const [over, ledger] = [trace(run), want(run).files.find(({ path }) => path === "budget_ledger.json")];
  const { never_launched: neverLaunched = [] } = JSON.parse(ledger?.text ?? "{}") as { readonly never_launched?: readonly string[] };
  return { verdict: String(over?.["verdict"]), exit: String(over?.["runner_exit"]), neverLaunched };
}

const itemRefused = ({ checkpoint }: RunHost): boolean =>
  /"budget_exhausted"|"kind":"refused"|"spend":/.test(JSON.stringify([checkpoint.rows, (checkpoint.records as Snap["records"])["fan"]]));

const hostOf = (scope: Scope) => host<App, Act, null, Snap>({
  open: async () => {
    const app = new RunHost({ ...typedGraph(graphOf(scope)), width: { nodes: 9, items: 2 } });
    return { run: app, answers: [], atRefusal: undefined, atItemRefusal: undefined, closes: await app.closes(({ key, launch }) => launch.kind === "gate" ? undefined : ending(scope, key)) };
  },
  act: async (app, act) => {
    if (act.op === "end") {
      app.run.end(act.key, act.how === "done" ? ending(scope, act.key) : DIED);
      if (act.how === "done" && nodeOf(act.key) === "fan") app.answers.push(act.key);
    }
    else if (act.op === "tick") app.run.nowMs += 1000;
    else {
      const before = app.run.children.map(({ key }) => key);
      await app.run.wake(act.op === "die");
      const started = app.run.children.map(({ key }) => key);
      if (itemRefused(app.run)) app.atItemRefusal ??= before;
      if (/"budget_exhausted"|"kind":"refused"/.test(JSON.stringify(app.run.checkpoint))) app.atRefusal ??= started;
      // Looked at when the store may have moved and not at every act: it plays the rest of the run.
      app.closes = await app.run.closes(({ key, launch }) => launch.kind === "gate" ? undefined : ending(scope, key));
    }
    return null;
  },
  observe: ({ run: app, answers, atRefusal, atItemRefusal, closes }) => ({
    ...app.facts(), closes, answers: [...answers], atRefusal, atItemRefusal, records: recordsOf(app), shown: shownOf(app),
    // The document runs its gates by itself, so only an agent is a child to end.
    running: app.running().flatMap(({ key, launch }) => launch.kind === "gate" ? [] : [key]),
    killed: app.children.flatMap(({ key, killed }) => killed === true ? [key] : []),
    unrecorded: app.children.flatMap(({ key, launch }) => launch.kind === "gate" || nodeOf(key) in recordsOf(app) ? [] : [key]),
  }),
});

const capped = (scope: Scope) => test<Act, undefined, { run: ReturnType<typeof hostOf> }>({
  id: `capped-run-${scope}`,
  description: "a spend cap refuses a step while agents, a fan and a timer run, with ends, wakes, deaths and the clock in any order",
  maxSteps: 32,
  hosts: { run: hostOf(scope) },
  choices: (w): Choice<Act>[] => {
    const { verdict, running: live } = w.snapshots.run;
    if (verdict !== undefined) return [];
    return [
      choice<Act>({ op: "wake" }, 5), choice<Act>({ op: "die" }), choice<Act>({ op: "tick" }, 2),
      ...live.flatMap((key) => [choice<Act>({ op: "end", key, how: "done" }, key === (scope === "fan" ? "fan#0" : "costly#0") ? 8 : 2), choice<Act>({ op: "end", key, how: "failed" })]),
    ];
  },
  act: (w, act) => { w.hosts.run.send(act); },
  check: (w) => {
    const { started, records, answers, atRefusal, atItemRefusal, killed, unrecorded, shown, verdict } = w.snapshots.run;
    checkRun(w.snapshots.run);
    assert(killed.length === 0, "cap-ends-nobody", `ended ${killed.join()}`);
    if (atItemRefusal !== undefined) {
      const late = started.filter((key) => nodeOf(key) === "fan" && !atItemRefusal.includes(key));
      assert(late.length === 0, "refused-fan-starts-nothing", `started ${late.join()} once the cap was spent`);
    }
    const fan = records["fan"];
    const rows = (fan !== undefined && "output" in fan ? fan.output as JsonObject : {})["all_results"] as readonly JsonObject[] | undefined;
    if (fan !== undefined) {
      assert(answers.every((key) => rows?.[Number(key.split("#")[1])]?.["status"] === "done"), "fan-keeps-its-answers", `${answers.join()} answered: ${JSON.stringify(fan)}`);
    }
    if (atRefusal !== undefined) {
      const begun = new Set(atRefusal.map(nodeOf));
      assert(started.every((key) => atRefusal.includes(key) || (nodeOf(key) === "fan" && begun.has("fan"))), "cap-starts-nothing",
        `ran ${atRefusal.join()} when the cap fell, then ${started.join()}`);
      assert(records["caught"]?.status !== "skipped", "cap-catches-nothing", JSON.stringify(records["caught"]));
      assert(verdict !== undefined || unrecorded.length > 0, "gate-holds-nothing", `every agent has its record and the run goes on: ${Object.keys(records).join()}`);
    }
    if (verdict === undefined || shown === undefined) return;
    assert(shown.verdict === verdict, "one-verdict", `the engine says ${verdict}, the trace ${shown.verdict}`);
    if (refusals(records).length === 0) return;
    assert(verdict === "partial" && shown.exit === "budget_exhausted", "capped-is-partial", `closed ${verdict}, ${shown.exit}`);
    assert(unrecorded.length === 0, "started-is-recorded", `no record of ${unrecorded.join()}`);
    // A gate that was open when the run closed is named there: it never let anything through.
    const lied = shown.neverLaunched.filter((id) => !["timer", "late", "question"].includes(id) && started.some((key) => nodeOf(key) === id));
    assert(lied.length === 0, "ledger-is-true", `started ${started.join()}, never launched ${lied.join()}`);
  },
});

export default capped("step");
export const run = capped("run");
export const fan = capped("fan");
