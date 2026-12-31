import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { answer, drive, hostEnv, open, spoke, want, type Harness, type RoundEnd, type Run, type Running, type Turn } from "../../src/index.ts";
import { answerFence } from "../../src/engine/answer.ts";
import type { JsonObject } from "../../src/grammar/types.ts";
import { runProbeSync } from "../support/probe-sync.ts";
import { checkpointOf, NO_FILES } from "../support/simulate.ts";
import { dies, GUARANTEES, type AdapterUnderTest, type ChildRow, type Snapshot } from "./kit.ts";

class DriverDied extends Error {}

const newRunDir = (): string => mkdtempSync(join(tmpdir(), "weef-drive-"));

function opened(graph: JsonObject, runDir: string, nowMs: number): Run {
  const run = open(graph, { env: hostEnv(), runDir, model: { provider: "kit", modelId: "kit" } },
    { nowMs, draw: Math.random, files: NO_FILES });
  assert.ok("run" in run, "the door refused the kit's graph");
  return run.run;
}

const OWN_LOOP: AdapterUnderTest = {
  drive: async ({ graph, seats, answers, death }) => {
    const runDir = newRunDir();
    const lives: Snapshot[][] = [[]];
    const rows: { key: string; state: ChildRow["state"] }[] = [];
    const sent: Record<string, Running> = {};
    const talks: Record<string, readonly Turn[]> = {};
    let stored: string | undefined;
    let skewMs = 0;
    const now = (): number => Date.now() + skewMs;
    const load = (): Run | undefined => stored === undefined ? undefined : JSON.parse(stored) as Run;
    const look = (): void => {
      const run = load();
      if (run !== undefined) lives.at(-1)?.push({ atMs: now(), checkpoint: checkpointOf(run), children: rows.map((row) => ({ ...row })) });
    };
    const harness: Harness = {
      now, load,
      save: (run) => {
        const was = load();
        const dying = lives.length === 1 && dies(death, was === undefined ? undefined : checkpointOf(was), checkpointOf(run));
        for (const side of ["before", "after"] as const) {
          if (side === "after") stored = JSON.stringify(run);
          look();
          if (dying && death?.side === side) throw new DriverDied();
        }
      },
      send: ({ id, key, text: prompt, launch }) => {
        const seat = seats[key];
        assert.ok(seat !== undefined && existsSync(launch.workDir), `${key} has a seat and a work dir`);
        let row = rows.find((one) => one.key === key);
        if (row === undefined || id in sent) rows.push(row = { key, state: "running" });
        else row.state = "running";
        const mine = row;
        for (const [path, text] of Object.entries(seat.writes ?? {})) {
          mkdirSync(dirname(join(runDir, path)), { recursive: true });
          writeFileSync(join(runDir, path), text);
        }
        const earlier = talks[key] ?? [];
        const says = seat.answersOnce === true && earlier.length > 0 ? "That is all." : answerFence(seat.says);
        const turns = talks[key] = [
          ...earlier,
          { role: "user", parts: [{ kind: "text", text: prompt }], answered: true, inputTokens: 0 },
          ...seat.refused === undefined ? spoke(says).map((turn) => ({ ...turn, inputTokens: earlier.length > 0 ? 0 : seat.spends ?? 0 })) : [],
        ];
        const ended = new Promise<RoundEnd>((resolve) => {
          if (seat.holds !== true) setImmediate(() => {
            mine.state = "ended";
            resolve({ turns, endedAtMs: now(), ...(seat.refused === undefined ? {} : { death: { kind: "model-error", detail: seat.refused } }) });
          });
        });
        return sent[id] = { said: () => turns, ended, end: () => { if (mine.state === "running") mine.state = "killed"; } };
      },
      rejoin: () => sent,
      probe: ({ file, argv, cwd, timeoutS }) => runProbeSync(argv, { file, cwd, timeoutS, timeoutNote: "timed out" }),
    };
    for (;;) {
      try {
        const { result, held, gates } = await drive(harness, () => opened(graph, runDir, now()));
        if (result === undefined) {
          assert.ok(held, "the drive is over, and neither is the run nor does it wait for a person");
          for (const { id } of gates) {
            const answered = answer(load() as Run, id, answers?.[id] ?? "");
            assert.ok("run" in answered, `${id} did not take its answer`);
            stored = JSON.stringify(answered.run);
          }
          continue;
        }
        const nodesDir = join(runDir, "nodes");
        const recordFiles = Object.fromEntries((existsSync(nodesDir) ? readdirSync(nodesDir) : []).map((name) => [`nodes/${name}`, readFileSync(join(nodesDir, name), "utf8")]));
        look();
        return { lives, endedAtMs: now(), recordFiles, outcome: result };
      } catch (cause) {
        if (!(cause instanceof DriverDied)) throw cause;
        lives.push([]);
        skewMs += death?.downMs ?? 0;
      }
    }
  },
};

for (const { law, holds } of GUARANTEES) test(`drive: ${law}`, () => holds(OWN_LOOP));

test("drive: a round that ends with its driver is asked again, as often as the restart limit lets it", async () => {
  const runDir = newRunDir();
  const graph = { name: "gone", nodes: [{ id: "a", type: "agent", goal: "answer", retry: { bounded: 0 } }], result: "a" };
  let stored: string | undefined;
  const sent: string[] = [];
  const life = (dies: boolean) => drive({
    load: () => stored === undefined ? undefined : JSON.parse(stored) as Run,
    save: (run) => { stored = JSON.stringify(run); },
    send: ({ id }) => {
      sent.push(id);
      if (dies) throw new DriverDied();
      return { said: () => [], ended: Promise.resolve({ turns: spoke(answerFence({ n: 1 })), endedAtMs: Date.now() }), end: () => {} };
    },
    probe: () => assert.fail("no gate asks for a check"),
  }, () => opened(graph, runDir, Date.now()));
  for (let lost = 0; lost < 3; lost += 1) await assert.rejects(life(true), DriverDied);
  const { result } = await life(false);
  assert.deepEqual(sent, ["a#0/1", "a#0/2", "a#0/3", "a#0/4"]);
  assert.equal(result?.verdict, "done");

  stored = undefined;
  sent.length = 0;
  for (let lost = 0; lost < 4; lost += 1) await assert.rejects(life(true), DriverDied);
  assert.equal((await life(false)).result?.verdict, "failed", "a child that takes its driver with it every time is given up on");
  assert.equal(sent.length, 4);
});

for (const during of ["send", "save", "said"] as const) test(`drive: a round that ends during another \`${during}\` is heard`, async () => {
  const graph = { name: "three", concurrency: 3, nodes: ["a", "b", "c"].map((id) => ({ id, type: "agent", goal: "answer", timeout: 30, retry: { bounded: 0 } })), result: "a" };
  const ends: Record<string, () => void> = {};
  const turns = spoke(answerFence({ n: 1 }));
  /** Lasts long enough for the news of an end to arrive before the loop goes on. */
  const meanwhile = async (at: typeof during): Promise<void> => {
    if (at === during) ends["a"]?.();
    await new Promise((resolve) => setImmediate(resolve));
  };
  const startedMs = Date.now();
  const { result } = await drive({
    load: () => undefined,
    save: async (run) => {
      if ("a" in want(run).records) ends["b"]?.();
      await meanwhile("save");
    },
    send: async ({ key }) => {
      const id = key.split("#")[0] ?? "";
      const ended = new Promise<RoundEnd>((resolve) => { ends[id] = () => { resolve({ turns, endedAtMs: Date.now() }); }; });
      if (id === "c") ends["c"]?.();
      if (id !== "a") await meanwhile("send");
      return { ended, end: () => {}, said: async () => { if (id === "b") await meanwhile("said"); return []; } };
    },
    probe: () => assert.fail("no gate asks for a check"),
  }, () => opened(graph, newRunDir(), Date.now()));
  assert.equal(result?.verdict, "done", JSON.stringify(result?.records));
  assert.ok(Date.now() - startedMs < 10_000, "it slept until the wall");
});

test("drive: a fan whose window cancelled its last item closes while another agent still runs", async () => {
  const graph = { name: "last-item", nodes: [
    { id: "slow", type: "agent", goal: "answer", timeout: 30, retry: { bounded: 0 } },
    { id: "fan", type: "agent", fanout: { goal: "do {item}", items: ["a", "b"], quorum: 1, quorum_drain_s: 0.05 } },
  ], result: "slow" };
  const turns = spoke(answerFence({ n: 1 }));
  let answers = (): void => {};
  const startedMs = Date.now();
  const { result } = await drive({
    load: () => undefined,
    save: (run) => { if ("fan" in want(run).records) answers(); },
    send: ({ key }) => ({
      said: () => [], end: () => {},
      ended: key === "fan#0" ? Promise.resolve({ turns, endedAtMs: Date.now() })
        : new Promise<RoundEnd>((resolve) => { if (key === "slow#0") answers = () => { resolve({ turns, endedAtMs: Date.now() }); }; }),
    }),
    probe: () => assert.fail("no gate asks for a check"),
  }, () => opened(graph, newRunDir(), Date.now()));
  assert.equal(result?.verdict, "done", JSON.stringify(result?.records));
  assert.ok(Date.now() - startedMs < 10_000, "it slept until the wall of the other agent");
});

test("drive: an agent whose account is at a limit is not asked again, however its harness words that", async () => {
  const detail = "You've hit your session limit · resets 3:45pm";
  const sent: string[] = [];
  const { result } = await drive({
    load: () => undefined, save: () => {}, probe: () => assert.fail("no gate asks for a check"),
    send: ({ id }) => {
      sent.push(id);
      return { said: () => [], end: () => {}, ended: Promise.resolve({ turns: [], endedAtMs: Date.now(), death: { kind: "model-error", detail, cause: "quota" } }) };
    },
  }, () => opened({ name: "limit", nodes: [{ id: "a", type: "agent", goal: "answer" }], result: "a" }, newRunDir(), Date.now()));
  assert.deepEqual(sent, ["a#0/1"]);
  assert.partialDeepStrictEqual(Object.values(result?.records ?? {}), [{ status: "failed", errorClass: "quota_exhausted" }]);
});

for (const [what, dies] of [["a slow store", false], ["a driver that died before it could send", true]] as const) test(`drive: ${what} takes nothing from the \`timeout\` of an agent`, async () => {
  const graph = { name: "late", nodes: [{ id: "a", type: "agent", goal: "answer", timeout: 30, retry: { bounded: 0 } }], result: "a" };
  const runDir = newRunDir();
  let stored: string | undefined;
  let skewMs = 0;
  let isDying: boolean = dies;
  const now = (): number => Date.now() + skewMs;
  const life = () => drive({
    now, rejoin: () => ({}), probe: () => assert.fail("no gate asks for a check"),
    load: () => stored === undefined ? undefined : JSON.parse(stored) as Run,
    save: (run) => {
      if (stored === undefined) skewMs += 60_000;
      stored = JSON.stringify(run);
      if (isDying) throw new DriverDied();
    },
    send: () => ({
      said: () => [], end: () => {},
      ended: new Promise<RoundEnd>((resolve) => { setTimeout(() => { resolve({ turns: spoke(answerFence({ n: 1 })), endedAtMs: now() }); }, 100); }),
    }),
  }, () => opened(graph, runDir, now()));
  if (dies) await assert.rejects(life(), DriverDied);
  isDying = false;
  const { result } = await life();
  assert.equal(result?.verdict, "done", JSON.stringify(result?.records));
});
