import { tell, type Command } from "./commands.ts";
import type { ProbeResult } from "./engine/adapter.ts";
import type { Unkept } from "./engine/declared-effects.ts";
import type { Turn } from "./engine/evidence.ts";
import { localFiles, type RunDir } from "./local-files.ts";
import { resumed, startCheck, want, type Probe, type Prompt, type Round, type RoundEnd, type Run, type Want } from "./run.ts";
import { ceilingBlown } from "./engine/evidence.ts";

export type Running = {
  /** When its prompt went out, by the clock of `now`: the `timeout` of its agent counts from then. When it is left out, that is the
   *  moment `send` was called. */
  readonly sentAtMs?: number | undefined;
  /** Everything its conversation holds by now, each prompt in it as a `user` turn (rule 12 in `run.ts`). A harness that
   *  knows by now what a round has used says it here too, and a round over a ceiling of its step is ended at once. */
  readonly said: () => readonly Turn[] | Promise<readonly Turn[]>;
  /** Its end, with everything its conversation holds then, prompts included, and the instant it happened. */
  readonly ended: Promise<RoundEnd>;
  /** Ends it early, if it has not ended by itself. `ended` need not say so. */
  readonly end: () => void | Promise<void>;
};

export type Harness = {
  /** The run as it was last saved, by this process or by one before it. */
  readonly load: () => Run | undefined | Promise<Run | undefined>;
  /** Durable once it returns, and a reader finds the whole of one save or of the one before. To tell the run's owner of
   *  it, send what is new in the notices of its `view` then, and in those of the loaded run before you drive it. */
  readonly save: (run: Run) => void | Promise<void>;
  /** Starts a round. A prompt whose key has had one before goes on in that conversation. */
  readonly send: (prompt: Prompt) => Running | Promise<Running>;
  /** Every round that earlier processes sent, by prompt id: a prompt that is not in it was never sent. Leave it out
   *  when a round ends with the process that sent it, and each is asked again, up to the run's restart limit. */
  readonly rejoin?: () => Readonly<Record<string, Running>> | Promise<Readonly<Record<string, Running>>>;
  /** Runs a gate's check, and ends it after `timeoutS`. For a harness that serves `exec` it runs the `command` of a step
   *  too (rule 13 in `run.ts`), and ends that at once when `unwanted` is aborted: its step was killed, or the run stopped.
   *  A command that was ended is gone when this resolves. */
  readonly probe: (probe: Probe, unwanted: AbortSignal) => ProbeResult | Promise<ProbeResult>;
  /** Hands over what the run is told while it is driven, at once and then as it comes. A command may be handed over again
   *  until its receipt is in the saved run: one that a driver took and never saved was not carried out. */
  readonly commands?: (take: (command: Command) => void) => void;
  /** Where runs share fewer seats than they could use: makes the seats of this run what `wanted` says, and answers which of
   *  its agents have one, by the key of their prompts. One of `prompts` keeps the seat it has. One of `queued`, or of
   *  `prompts` that lost its seat with the driver before, gets one when it is its turn. Every other one gives it back. It is
   *  asked again and again while an agent waits for a seat. Open such a run with `seats: []` (`Host` in `run.ts`). */
  readonly seats?: (wanted: Want) => readonly string[] | Promise<readonly string[]>;
  /** For a harness that serves `repo` or `bead_close` (`ValidateEnv.serves`). Everything waits until it has answered. */
  readonly unkept?: Unkept;
  /** The clock every `endedAtMs` is read from: `Date.now` when it is left out. */
  readonly now?: () => number;
  /** The run dir: on this machine's disk when it is left out. */
  readonly files?: RunDir;
};

/** The furthest ahead a timer can be set. A run woken early waits again. */
const LONGEST_NAP_MS = 2 ** 31 - 1;
/** How often a driver looks for a seat, and at what a round has used that may use only so much. */
const SEAT_LOOK_MS = 200;
const CEILING_LOOK_MS = 1000;

/** Drives the run that was saved, or the one `opened` makes when none was, until it is over or only a person can
 *  move it. To answer a gate then, save what `answer` makes of the loaded run, and drive again. While this goes on, as it
 *  does beside agents and until a gate's deadline, hand it the answer through `commands`. A member that throws ends the
 *  drive, and driving again goes on from what was saved. */
export async function drive(harness: Harness, opened: () => Run): Promise<Want> {
  const commands: Commands = new Map();
  try {
    return await driven(harness, opened, commands);
  } finally {
    // None is left when the run is over or held. When a member threw, nobody else would end them.
    await endCommands(commands, () => true);
  }
}

/** The commands of `exec` steps that run, by the id of their probe. One leaves as it ends, so that no harness is told to
 *  end what is gone: by then its number may be another process's. */
type Commands = Map<string, { readonly unwanted: AbortController; readonly gone: Promise<void> }>;

async function endCommands(commands: Commands, isUnwanted: (id: string) => boolean): Promise<void> {
  await Promise.all([...commands].filter(([id]) => isUnwanted(id)).map(([, { unwanted, gone }]) => { unwanted.abort(); return gone; }));
}

async function driven(harness: Harness, opened: () => Run, commands: Commands): Promise<Want> {
  const { now = Date.now } = harness;
  const rounds = new Map<string, { readonly running: Running; readonly sentAtMs?: number | undefined; over?: RoundEnd }>();
  const probes: Record<string, ProbeResult> = {};
  const asked = new Set<string>();
  /** The checks an earlier driver started, which ended with it. */
  const cut = new Set<string>();

  const told: Command[] = [];
  let news = false;
  let fault: { readonly cause: unknown } | undefined;
  let wake = (): void => {};
  const hear = <T>(told: Promise<T>, take: (value: T) => void): void => {
    void told.then(take).catch((cause: unknown) => { fault = { cause }; }).then(() => { news = true; wake(); });
  };
  const nap = (untilMs: number): Promise<void> => new Promise((resolve) => {
    if (news) return resolve();
    const timer = untilMs === Infinity ? undefined : setTimeout(resolve, Math.min(Math.max(0, untilMs - now()), LONGEST_NAP_MS));
    wake = () => { clearTimeout(timer); resolve(); };
  });
  const follow = (id: string, running: Running, calledAtMs?: number): void => {
    const round: { readonly running: Running; readonly sentAtMs?: number | undefined; over?: RoundEnd } = { running, sentAtMs: running.sentAtMs ?? calledAtMs };
    rounds.set(id, round);
    hear(running.ended, (end) => { round.over ??= end; });
  };

  const stored = await harness.load();
  let run = stored === undefined ? opened() : resumed(stored, now());
  if (stored !== undefined) for (const { id } of want(run).probes) cut.add(id);
  const files = harness.files ?? localFiles(run.runDir);
  if (stored === undefined) await harness.save(run);
  else if (harness.rejoin !== undefined) for (const [id, running] of Object.entries(await harness.rejoin())) follow(id, running);
  else for (const { id } of want(run).prompts) follow(id, lost(now()));

  harness.commands?.((command) => { told.push(command); news = true; wake(); });
  for (;;) {
    const wanted = want(run);
    files.fill(wanted);
    const listed = new Set(wanted.prompts.map(({ id }) => id));
    for (const [id, round] of rounds) {
      if (listed.has(id) || round.over !== undefined) continue;
      round.over = { turns: await round.running.said(), endedAtMs: now() };
      await round.running.end();
    }
    await endCommands(commands, (id) => !wanted.probes.some((probe) => probe.id === id));
    let seats: readonly string[] | undefined;
    /** Sends every prompt whose agent has a seat, and says whether an agent that waited for one has it now. */
    const takeSeats = async (): Promise<boolean> => {
      seats = await harness.seats?.(wanted);
      const has = ({ key }: { readonly key: string }): boolean => seats === undefined || seats.includes(key);
      for (const prompt of wanted.prompts) {
        if (rounds.has(prompt.id) || !has(prompt)) continue;
        const calledAtMs = now();
        follow(prompt.id, await harness.send(prompt), calledAtMs);
      }
      return wanted.queued.some(has);
    };
    const granted = await takeSeats();
    const limited = wanted.prompts.filter(({ launch }) => launch.maxApiCalls !== undefined || launch.maxInputTokens !== undefined);
    const overCeiling = async (): Promise<boolean> => {
      for (const { id, launch } of limited) {
        const round = rounds.get(id);
        if (round !== undefined && round.over === undefined && ceilingBlown(await round.running.said(), launch) !== undefined) return true;
      }
      return false;
    };
    // What the run has just been told may end a step whose command would have done something by then.
    for (const probe of told.length > 0 ? [] : wanted.probes) {
      if (asked.has(probe.id)) continue;
      asked.add(probe.id);
      const start = cut.has(probe.id) ? startCheck(probe, now()) : probe;
      const unwanted = new AbortController();
      const running = (async () => "over" in start ? start.over : harness.probe({ ...probe, timeoutS: start.timeoutS }, unwanted.signal))();
      // One that fails is heard of below.
      if (probe.command !== undefined) commands.set(probe.id, { unwanted, gone: running.then(() => {}, () => {}).then(() => { commands.delete(probe.id); }) });
      hear(running, (result) => { probes[probe.id] = result; });
    }
    if ((wanted.result !== undefined || wanted.held) && told.length === 0) return wanted;

    // A look that finds no seat and no round over its ceiling is no news to the run, so it is not woken for one.
    for (let due = granted; !due;) {
      const { wakeAtMs = Infinity, queued, prompts } = wanted;
      const seatless = queued.length > 0 || prompts.some(({ id }) => !rounds.has(id));
      await nap(Math.min(wakeAtMs, now() + (seatless ? SEAT_LOOK_MS : limited.length > 0 ? CEILING_LOOK_MS : Infinity)));
      due = news || now() >= wakeAtMs || (seatless && await takeSeats()) || await overCeiling();
    }
    news = false;
    if (fault !== undefined) throw fault.cause;
    const nowMs = now();
    const seen: Record<string, Round> = {};
    for (const [id, round] of rounds) {
      const turns = round.over === undefined ? await round.running.said() : [];
      // Asked after its words were read: one that ended meanwhile is reported with all of them.
      const { sentAtMs } = round;
      seen[id] = round.over === undefined ? { state: "running", turns, sentAtMs } : { state: "ended", ...(round.over as RoundEnd), sentAtMs };
    }
    const { unkept } = harness;
    run = tell(run, told.splice(0), { rounds: seen, probes }, {
      nowMs, draw: Math.random, files, ...(seats === undefined ? {} : { seats }), ...(unkept === undefined ? {} : { unkept }),
    });
    await harness.save(run);
  }
}

/** A round that ended with the process that sent it. */
const lost = (nowMs: number): Running => ({
  said: () => [], end: () => {},
  ended: Promise.resolve({ turns: [], endedAtMs: nowMs, death: { kind: "interrupted", detail: "the process that sent it is gone" } }),
});
