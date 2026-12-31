// The in-memory adapter: a store in a variable, the scripted tape its children answer from, the files they leave
// and a clock that jumps to the next instant anything waits for; `events_order` is empty by design.
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toGraph } from "../../src/grammar/parse.ts";
import { answerFence } from "../../src/engine/answer.ts";
import { wireNodesOf } from "../../src/engine/admit.ts";
import { settleChild } from "../../src/engine/children.ts";
import { efp, stampOf } from "../../src/engine/fingerprint.ts";
import { runProbeSync } from "./probe-sync.ts";
import { liveChildOf, runLaunch, type ChildKey, type RunWave } from "../../src/engine/run-state.ts";
import { parseErrorClass, type ChildOutcome, type NodeRecord } from "../../src/engine/state.ts";
import { answer, next, trace, want, type ChildDeath, type ProbeResult, type Prompt, type Round, type RoundEnd, type Run, type RunDir, type Seen, type Turn, type Want } from "../../src/index.ts";
import { isJsonObject } from "../../src/json.ts";
import { openLaunch } from "../../src/run.ts";
import type { Graph, JsonObject, JsonValue, NodeId } from "../../src/grammar/types.ts";

export const agent = (id: string, more: JsonObject = {}): JsonObject => ({ id, type: "agent", goal: `do ${id}`, retry: { bounded: 0, transient: 0 }, ...more });
export const NO_FILES = { read: () => undefined, count: () => 0, answer: () => undefined };
export const hostAtS = (atS: number) => ({ nowMs: atS * 1000, draw: () => 0, files: NO_FILES });
export const hostAtMs = (nowMs: number) => ({ nowMs, draw: () => 0, files: NO_FILES });

/** One child's scripted behaviour, in the shape of a fixture's `script.json`. */
export type TapeEntry = {
  readonly answer?: JsonValue;
  readonly reply?: string;
  readonly exit?: number;
  readonly stdout_text?: string;
  readonly stderr?: string;
  readonly sleep_before?: number;
  readonly sleep_after?: number;
  readonly tool?: string;
  readonly hold_until_file?: string;
  readonly files?: Readonly<Record<string, string>>;
  readonly answer_json?: string;
  readonly answer_json_mtime?: number;
  readonly error?: string;
  readonly spend_tokens?: number;
  readonly outcome?: string;
  readonly settle?: number;
};

/** The entry a seat reads (`<node>` or `<node>.<index>`): the tape's `<node>#<index>`, then the bare node, then `*`. */
export function tapeEntryFor<E>(agents: Readonly<Record<string, E>>, segment: string): E {
  const dot = /^(.*)\.(\d+)$/u.exec(segment);
  const candidates = dot === null
    ? [`${segment}#0`, segment, "*"]
    : [`${dot[1] ?? ""}#${dot[2] ?? ""}`, `${segment}#0`, dot[1] ?? "", "*"];
  for (const key of candidates) {
    const entry = agents[key];
    if (entry !== undefined) return entry;
  }
  throw new Error(`faux script: no entry for '${segment}' (the tape names ${Object.keys(agents).join(",") || "nothing"})`);
}

export type Script = {
  readonly node_timeout?: number;
  readonly concurrency?: number;
  readonly item_concurrency?: number;
  readonly agents?: Readonly<Record<string, TapeEntry>>;
  readonly gates?: Readonly<Record<string, string>>;
  /** Files the orchestrator put in the run dir before the runner booted, keyed run-dir-relative, written verbatim plus a `"\\n"`. */
  readonly files?: Readonly<Record<string, string>>;
};

export type Fixture = {
  readonly name: string;
  readonly graph: Graph;
  readonly wire: ReadonlyMap<NodeId, JsonObject>;
  readonly script: Script;
  readonly trace: JsonObject;
  /** One callback per pass and per spawn with the live nodes and items, for the F6 caps property; nothing else reads it. */
  readonly observe?: ((event: SimEvent) => void) | undefined;
  /** Told of every prompt the run sends, in the order it is sent: the text weef writes for the agent. */
  readonly onPrompt?: ((prompt: Prompt) => void) | undefined;
};

/** What the simulator's wave looked like at one instant: distinct live nodes, and live items per node. */
type SimEvent =
  | { readonly kind: "pass"; readonly wave: WaveSnapshot; readonly clockMs: number }
  | { readonly kind: "spawn"; readonly node: NodeId; readonly index: number | undefined; readonly wave: WaveSnapshot };

/** What a driver's death leaves: the run last stored, every child prompted in order, and the files they left. */
export type MemoryStore = {
  run?: Run;
  readonly children: MemoryChild[];
  /** By absolute path. */
  files?: Map<string, { readonly text: string; readonly mtimeMs: number }>;
  /** How long it takes to read one round; absent, no time. */
  readonly readMs?: number;
  readonly onStart?: (child: MemoryChild) => void;
  /** Told on the way into each store and again once it landed; a throw either side is the driver's death there. */
  readonly onCommit?: (side: "before" | "after", checkpoint: RunWave, nowMs: number) => void;
};

type MemoryChild = {
  readonly key: string;
  /** The id of the prompt it was last sent, and what the tape says to it. */
  prompt: string;
  speech: Speech;
  /** How that round ended, once a look has found it did; an end written here may lie ahead of the clock and wakes nobody. */
  end?: RoundEnd | undefined;
  killed?: boolean;
};

/** `endsMs` is when the round ends: by itself, or because it was killed. `before` is the conversation up to and with its prompt. */
type Speech = { readonly entry: TapeEntry; readonly sentMs: number; readonly endsMs: number; readonly before: readonly Turn[] };

/** The run's own part of the document, as the engine's codec reads it. */
export const checkpointOf = ({ wave }: Run): RunWave => wave;

type WaveSnapshot = {
  /** Live nodes — the count `plan`'s wave slots are spent against. */
  readonly nodes: number;
  /** Live items of one fan-out node, by node id; a consolidate batch takes the cell's own pool. */
  readonly items: Readonly<Record<string, number>>;
};

/** A wire object under construction: `JsonObject`'s index signature is read-only by design. */
type Built = { [key: string]: JsonValue };

/** A graph as core's own parser builds it, beside the node objects as written; no rule runs. */
export function typedGraph(source: JsonObject): { readonly graph: Graph; readonly wire: ReadonlyMap<NodeId, JsonObject> } {
  return { graph: toGraph(source), wire: wireNodesOf(source) };
}

export function submittedGraph({ graph, wire }: Pick<Fixture, "graph" | "wire">): JsonObject {
  return { ...graph, nodes: [...wire.values()] } as unknown as JsonObject;
}

export function fixtureNames(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/** The records a fixture's trace implies, status plus output/error, stamped with efp; a trace is normalized (no `harvest`), so only
 * `## Inputs` rendering is pinned this way. */
export function recordsFromTrace(fixture: Fixture): Map<NodeId, NodeRecord> {
  return recordsFromEntries(fixture.wire, (fixture.trace["nodes"] as JsonObject | undefined) ?? {});
}

/** `recordsFromTrace`'s law over a bare entry map; an entry whose id is not a node of the graph is dropped. */
export function recordsFromEntries(
  wire: ReadonlyMap<NodeId, JsonObject>,
  entries: Readonly<Record<string, JsonValue>>,
): Map<NodeId, NodeRecord> {
  const memo = new Map<string, string>();
  const out = new Map<NodeId, NodeRecord>();
  for (const [id, raw] of Object.entries(entries)) {
    if (!isJsonObject(raw)) continue;
    const entry = raw;
    const status = entry["status"] as string | undefined;
    if (status !== "done" && status !== "partial" && status !== "failed" && status !== "skipped") continue;
    const stored = wire.get(id as NodeId);
    if (stored === undefined) continue;
    const stamp = stampOf(efp(wire, stored, memo));
    const errorClass = parseErrorClass(entry["error_class"]);
    const error = entry["error"] as string | undefined;
    const death = { ...(errorClass === undefined ? {} : { errorClass }), ...(error === undefined ? {} : { error }) };
    const output = entry["output"] as JsonValue | undefined;
    if (status === "done") out.set(id as NodeId, { status, output: output ?? null, ...stamp });
    else if (status === "partial") out.set(id as NodeId, { status, output: output ?? null, ...death, ...stamp });
    else if (status === "skipped") out.set(id as NodeId, { status, ...(output === undefined ? {} : { output }), ...death, ...stamp });
    else out.set(id as NodeId, { status: "failed", ...(output === undefined ? {} : { output }), ...death, ...stamp });
  }
  return out;
}

export function loadFixture(dir: string, name: string): Fixture {
  const read = (file: string): JsonObject =>
    JSON.parse(readFileSync(`${dir}/${name}/${file}`, "utf8")) as JsonObject;
  const loaded = typedGraph(read("graph.json"));
  return {
    name,
    graph: loaded.graph,
    wire: loaded.wire,
    script: read("script.json") as Script,
    trace: read("trace.json"),
  };
}

export function ladderVerdict(outcome: ChildOutcome) {
  return settleChild(outcome);
}

/** What a conversation holds at an instant: its last round has said nothing before `sleep_before` is over, then all of it. */
function heard(speech: Speech, nowMs: number): readonly Turn[] {
  return [...speech.before, ...said(speech, nowMs)];
}

function said({ entry, sentMs, endsMs }: Speech, nowMs: number): readonly Turn[] {
  if (Math.min(nowMs, endsMs) < sentMs + (entry.sleep_before ?? 0) * 1000) return [];
  const text = entry.reply ?? (entry.answer === undefined ? undefined : answerFence(entry.answer));
  const inputTokens = entry.spend_tokens ?? 0;
  if (entry.error !== undefined) return [{ role: "assistant", parts: [], answered: false, inputTokens }];
  // A silent child still reached its model, so its death is not one to ask again for free.
  return [{ role: "assistant", parts: text === undefined ? [] : [{ kind: "text", text }], answered: true, inputTokens }];
}

/** The child's death: its exit, over the merged capture it is typed from, the reply first and `stderr` last. */
function deathOf({ entry }: Speech): ChildDeath | undefined {
  if (entry.error !== undefined) return { kind: "model-error", detail: entry.error };
  if ((entry.exit ?? 0) === 0) return undefined;
  return { kind: "exit", code: entry.exit ?? 1, capture: [entry.reply, entry.stdout_text, entry.stderr].filter((part) => part !== undefined).join("\n") };
}

type Simulated = {
  readonly trace: Built;
  readonly records: ReadonlyMap<NodeId, NodeRecord>;
  readonly clockMs: number;
};

export const RUN_DIR = "/weef-sim";

/** Run one fixture to its verdict, or to the gates that hold it; `startMs` seeds the clock, `store` is what a life leaves so a
 * second call resumes it. */
export function simulate(fixture: Fixture, startMs = 1_700_000_000_000, store: MemoryStore = { children: [] }): Simulated {
  const { graph, script } = fixture;
  let nowMs = startMs;
  const disk = store.files ??= new Map(Object.entries(script.files ?? {}).map(([path, text]) => [`${RUN_DIR}/${path}`, { text: `${text}\n`, mtimeMs: startMs }]));
  const files: RunDir = {
    read: (path) => {
      const file = disk.get(`${RUN_DIR}/${path}`);
      return file === undefined ? undefined : Buffer.from(file.text, "utf8");
    },
    count: (workDir) => [...disk.keys()].filter((path) => path.startsWith(`${workDir}/`)).length,
    answer: (workDir) => disk.get(`${workDir}/answer.json`),
    fill: (wanted) => { for (const { path, text } of wanted.files) disk.set(`${RUN_DIR}/${path}`, { text, mtimeMs: nowMs }); },
  };
  const host = () => ({ nowMs, draw: () => 0, files });
  const probes: Record<string, ProbeResult> = {};

  // The graph asks for the width of the script itself: one that asks for nothing gets 4, whatever the caps allow.
  const width = { concurrency: knob(script.concurrency), item_concurrency: knob(script.item_concurrency) };
  let run = store.run ?? save(openLaunch(runLaunch({ graph: { ...width, ...submittedGraph(fixture) } }, {
    model: { provider: "tape", modelId: "tape" }, restartLimit: 0,
    caps: { maxConcurrency: width.concurrency, maxItemConcurrency: width.item_concurrency },
  }), RUN_DIR, host()));
  for (let pass = 0; pass < 600; pass += 1) {
    const wanted = want(run);
    act(wanted);
    if (wanted.result !== undefined) return ended();
    for (const { id } of wanted.gates) {
      const given = script.gates?.[id];
      const answered = given === undefined ? undefined : answer(run, id, given);
      if (answered !== undefined && "run" in answered) run = save(answered.run);
    }
    const { prompts, held, wakeAtMs = Infinity } = want(run);
    if (held) return ended();
    const ends = store.children.flatMap(({ prompt, speech, end, killed }) => {
      if (killed === true) return [];
      if (end === undefined) return [speech.endsMs];
      // The run still asks for a prompt that has ended: the driver that found the end died before it stored it. So it wakes this one at once.
      return end.endedAtMs <= nowMs && prompts.some(({ id }) => id === prompt) ? [nowMs] : [];
    });
    nowMs = Math.max(nowMs, wanted.probes.length > 0 ? nowMs : Math.min(wakeAtMs, ...ends));
    const woke = host();
    run = save(next(run, look(), woke));
  }
  throw new Error(`simulate(${fixture.name}): no verdict in 600 passes`);

  function ended(): Simulated {
    return { trace: { ...trace(run) }, records: new Map(Object.entries(run.wave.records)) as Map<NodeId, NodeRecord>, clockMs: nowMs };
  }

  function knob(value: number | undefined): number {
    return typeof value === "number" && value >= 1 ? Math.floor(value) : 1;
  }

  function save(after: Run): Run {
    const checkpoint = checkpointOf(after);
    observeStarts(checkpoint.live, checkpoint.live.filter((key) => store.run?.wave.live.includes(key) !== true));
    store.onCommit?.("before", checkpoint, nowMs);
    store.run = after;
    store.onCommit?.("after", checkpoint, nowMs);
    return after;
  }

  /** Makes true what the document wants. */
  function act(wanted: Want): void {
    files.fill(wanted);
    for (const child of store.children) {
      if (child.end !== undefined || child.killed === true || wanted.prompts.some(({ id }) => id === child.prompt)) continue;
      child.killed = true;
      child.speech = { ...child.speech, endsMs: Math.min(child.speech.endsMs, nowMs) };
    }
    for (const prompt of wanted.prompts) {
      const child = store.children.find(({ key }) => key === prompt.key);
      if (child?.prompt === prompt.id) continue;
      fixture.onPrompt?.(prompt);
      const round = { prompt: prompt.id, speech: speak(prompt, child === undefined ? [] : heard(child.speech, nowMs)) };
      if (child !== undefined) {
        Object.assign(child, { ...round, end: undefined, killed: false });
        continue;
      }
      const started: MemoryChild = { key: prompt.key, ...round };
      store.children.push(started);
      store.onStart?.(started);
    }
    for (const { id, gate, file, argv, timeoutS, command } of wanted.probes) {
      if (command !== undefined) {
        const { exit = 0, answer = null, reply = JSON.stringify(answer) } = tapeEntryFor(script.agents ?? {}, gate);
        const printed = (text: string) => ({ bytes: Buffer.byteLength(text), head: text });
        probes[id] ??= { lastExit: null, stdoutTail: "", stderrTail: "", command: { kind: "ran", exit, timedOut: false, durationMs: 1, stdout: printed(reply), stderr: printed("") } };
        continue;
      }
      // In a directory of its own, so a relative path resolves the same on every host.
      probes[id] ??= runProbeSync(argv, { file, cwd: mkdtempSync(join(tmpdir(), "weef-probe-")), timeoutS, timeoutNote: `check timed out after ${String(timeoutS)}s` });
    }
  }

  function look(): Seen {
    const rounds: Record<string, Round> = {};
    for (const child of store.children) {
      nowMs += store.readMs ?? 0;
      const { speech, prompt } = child;
      if (child.end === undefined && speech.endsMs <= nowMs) child.end = { turns: heard(speech, nowMs), endedAtMs: speech.endsMs, death: deathOf(speech) };
      rounds[prompt] = child.end !== undefined && child.end.endedAtMs <= nowMs ? { state: "ended", ...child.end } : { state: "running", turns: heard(speech, nowMs) };
    }
    return { rounds, probes };
  }

  /** A prompt is sent: the child leaves its files, and speaks and ends as the tape says. */
  function speak({ key, text, launch: { workDir } }: Prompt, earlier: readonly Turn[]): Speech {
    const entry = tapeEntryFor(script.agents ?? {}, key.replace(/#0$/u, "").replace("#", "."));
    for (const [path, text] of Object.entries(entry.files ?? {})) disk.set(`${RUN_DIR}/${path}`, { text: `${text}\n`, mtimeMs: nowMs });
    // `answer_json_mtime` backdates the file to before this attempt.
    if (entry.answer_json !== undefined) disk.set(`${workDir}/answer.json`, { text: entry.answer_json, mtimeMs: entry.answer_json_mtime === undefined ? nowMs : 0 });
    const before: readonly Turn[] = [...earlier, { role: "user", parts: [{ kind: "text", text }], answered: true, inputTokens: 0 }];
    return { entry, before, sentMs: nowMs, endsMs: nowMs + ((entry.sleep_before ?? 0) + (entry.sleep_after ?? 0)) * 1000 };
  }

  /** What was live as the wake ended, then as each of its starts joined. */
  function observeStarts(live: readonly ChildKey[], starts: readonly ChildKey[]): void {
    if (fixture.observe === undefined) return;
    const there = live.filter((key) => !starts.includes(key));
    fixture.observe({ kind: "pass", wave: snapshot(there), clockMs: nowMs });
    for (const key of starts) {
      there.push(key);
      const child = liveChildOf(key, graph);
      if (child.kind === "agent" || child.kind === "item") {
        fixture.observe({ kind: "spawn", node: child.node.id, index: child.kind === "item" ? child.index : undefined, wave: snapshot(there) });
      }
    }
  }

  function snapshot(keys: readonly ChildKey[]): WaveSnapshot {
    const children = keys.map((key) => liveChildOf(key, graph));
    const items: Record<string, number> = {};
    for (const child of children) if (child.kind === "item") items[child.node.id] = (items[child.node.id] ?? 0) + 1;
    return { nodes: new Set(children.map((child) => child.node.id)).size, items };
  }
}
