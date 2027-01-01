import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { Unreached, type EndedSession, type Session, type Talk } from "@weefco/weef";
import { hermesBin, homeOf, homeOr } from "./homes.ts";
import { chatNow, hasHeard, keyOf } from "./sessions.ts";

/** The gateway is not there, does not answer or says no. `reason` is its own word for its no. */
class No extends Unreached {
  readonly reason: string | undefined;
  constructor(message: string, reason?: string) {
    super(message);
    this.reason = reason;
  }
}

/** How long one connection may take, from its ticket to its end. */
const LIMIT_MS = 30_000;

/** How long ending what sessions left may take: a slow gateway slows no step or command past the host's own limit. */
const LEFT_MS = 9_000;

/** How long turns that were interrupted may take to be over, all of them together. */
const TURNS_MS = 3_000;

const placeOf = ({ home, profile }: Session): string => homeOf(homeOr(home), profile);

export const chatOf: NonNullable<Talk["chatOf"]> = (of) => keyOf(of.id, placeOf(of));

/** Gives the chat of a session a prompt, in the session that it has now. That one takes it up at once, or after what it is at. Two with the
 *  same `id` are one prompt; a session in the middle of a turn gets nothing and is `busy`, unless the prompt may `queue`. */
export const prompt: Talk["prompt"] = (to, message, queue) => {
  const place = placeOf(to);
  return connected(place, async (call) => {
    // Looked up as late as this, because `/new` may come while it connects.
    const { session_id, running } = await call("session.resume", { session_id: chatNow(to, place), omit_messages: true });
    if (running === true && !queue) return "busy";
    const said = message();
    // Hermes knows an id only in the session that it came to, and the chat may have had another one when a driver died.
    if (said === undefined || hasHeard(said.id, place)) return "taken";
    try {
      await call("prompt.submit", { session_id, text: said.text, input_id: said.id, queued: true });
    } catch (cause) {
      // It has one of this id already, in other words.
      if (!(cause instanceof No) || cause.reason !== "admission_conflict") throw cause;
    }
    return "taken";
  });
};

const whyOf = (cause: unknown): string => cause instanceof Error && cause.message !== "" ? cause.message : String(cause);

/** Ends what the agents of these sessions have going on in the gateway, their turns and their background commands: one session after the
 *  other over one connection for each home, and the homes side by side. */
export const endLeft: NonNullable<Talk["endLeft"]> = async (sessions) => {
  const places = new Map<string, EndedSession[]>();
  for (const one of sessions) places.set(placeOf(one), [...(places.get(placeOf(one)) ?? []), one]);
  const all = await Promise.all([...places].map(async ([place, mine]) => {
    const whys = new Map<string, string | undefined>();
    const lost = await connected(place, async (call) => {
      const turns = new Map<string, Turn>();
      for (const one of mine) whys.set(one.id, await endIn(call, one, turns).catch(whyOf));
      // The tool call that an interrupted turn is at may start a command yet.
      const end = Date.now() + TURNS_MS;
      for (const [id, turn] of turns) whys.set(id, await endAfter(call, id, turn, end).catch(whyOf));
    }, LEFT_MS).catch(whyOf);
    return mine.map(({ id }) => {
      const why = whys.has(id) ? whys.get(id) : lost;
      return { session: id, ...(typeof why === "string" ? { why } : {}) };
    });
  }));
  return all.flat();
};

/** A turn of an agent that was interrupted, and when it was last seen to go on. */
type Turn = { readonly generation: unknown; readonly seenMs: number };

/** The word with which the gateway refused a call. That it is gone or hangs is none. */
const refusal = (cause: unknown): string => {
  if (!(cause instanceof No) || cause.reason === undefined) throw cause;
  return cause.reason;
};

/** Hermes lets a session go when its client ends, and lists nothing for one that nobody has resumed. One that it has no more is undefined. */
async function resumed(call: Call, id: string): Promise<Fields | undefined> {
  const said = await call("session.resume", { session_id: id, omit_messages: true }).catch(refusal);
  if (typeof said !== "string") return said;
  if (said === "not_found") return undefined;
  throw new No(`the gateway refused session.resume: ${said}`);
}

/** Interrupts the turn of a session that began before `beforeMs`, which goes to `turns`, and ends its commands. */
async function endIn(call: Call, { id, beforeMs }: EndedSession, turns: Map<string, Turn>): Promise<string | undefined> {
  const session = await resumed(call, id);
  if (session === undefined) return undefined;
  const { session_id, running, execution_generation: generation, turn_started_at: startedS } = session;
  const undated = running === true && typeof startedS !== "number";
  if (undated) return endCommands(call, session_id, beforeMs, "its turn goes on, and Hermes does not say when that began, so it may be somebody else's");
  if (running !== true || Number(startedS) * 1000 >= beforeMs) return endCommands(call, session_id, beforeMs);
  // While its own turn goes on, all that there is in the session is of the agent.
  const seenMs = Date.now();
  const said = await call("session.interrupt", { session_id, execution_generation: generation }).catch(refusal);
  // That turn is over.
  if (said === "stale_generation") return endCommands(call, session_id, seenMs);
  if (typeof said === "string") return endCommands(call, session_id, seenMs, `its turn goes on: the gateway refused session.interrupt: ${said}`);
  turns.set(id, { generation, seenMs });
  return endCommands(call, session_id, seenMs);
}

/** Waits for the end of an interrupted turn, and ends what it has started until then. */
async function endAfter(call: Call, id: string, { generation, seenMs }: Turn, endMs: number): Promise<string | undefined> {
  for (let lastMs = seenMs; ; await sleep(100)) {
    const session = await resumed(call, id);
    if (session === undefined) return undefined;
    // By now somebody else's turn goes on.
    if (session["execution_generation"] !== generation) return endCommands(call, session["session_id"], lastMs);
    lastMs = Date.now();
    if (session["running"] !== true) return endCommands(call, session["session_id"], lastMs);
    if (lastMs >= endMs) return endCommands(call, session["session_id"], lastMs, "its turn was interrupted and still goes on");
  }
}

/** Ends the commands of a session that were started by then, each with its scope, and says which it could not end, after `turn`. */
async function endCommands(call: Call, session_id: unknown, untilMs: number, turn?: string): Promise<string | undefined> {
  const { processes } = await call("process.list", { session_id });
  if (!Array.isArray(processes)) throw new Error("the gateway gave no list of processes");
  const notes: string[] = [];
  for (const { session_id: process_id, command, started_epoch: startedS } of processes as readonly Fields[]) {
    const note = (why: string): void => { notes.push(`${String(process_id)} (${String(command).slice(0, 80)}): ${why}`); };
    if (typeof startedS !== "number" || startedS <= 0) { note("Hermes does not say when it was started, so it may be somebody else's"); continue; }
    if (startedS * 1000 > untilMs) continue;
    const killed = await call("process.kill", { session_id, process_id }).catch(refusal);
    if (killed === "process_not_found") continue;
    if (typeof killed === "string") { note(killed); continue; }
    const { status, error, scope_stop_failed: scope } = killed;
    if (status !== "killed" && (status !== "already_exited" || scope)) note(String(error ?? (scope ? `its scope ${String(scope)} did not stop` : status)));
  }
  const commands = notes.length === 0 ? [] : [`could not end ${String(notes.length)} of its commands: ${notes.join("; ")}`];
  const whys = [...(turn === undefined ? [] : [turn]), ...commands];
  return whys.length === 0 ? undefined : whys.join("; ");
}

/** Hands a text to the turn a session is in the middle of, which reads it after the tool call it is at. */
export const steer: Talk["steer"] = (to, text) => {
  const { id } = to;
  return connected(placeOf(to), async (call) => {
    const { session_id, running, execution_generation } = await call("session.resume", { session_id: id, omit_messages: true });
    if (running !== true) throw new No("its session is in no turn");
    const { status } = await call("session.steer", { session_id, text, execution_generation });
    if (status !== "queued") throw new No(`its session did not take it: ${String(status)}`);
  });
};

type Fields = Readonly<Record<string, unknown>>;
type Call = (method: string, params: Fields) => Promise<Fields>;
type Answer = { readonly id?: unknown; readonly result?: Fields; readonly error?: { readonly message?: string; readonly data?: Fields } };

async function connected<T>(home: string, use: (call: Call) => Promise<T>, limitMs = LIMIT_MS): Promise<T> {
  const end = Date.now() + limitMs;
  const { url, protocol, protocols } = await attached(home, limitMs);
  const socket = new WebSocket(url, [...protocols]);
  const asked = new Map<unknown, (answer: Answer) => void>();
  let timer: NodeJS.Timeout | undefined;
  const lost = new Promise<never>((_, no) => {
    timer = setTimeout(() => { no(new No(`the gateway did not answer in ${String(limitMs / 1000)} s`)); }, Math.max(0, end - Date.now()));
    socket.addEventListener("close", ({ code }) => { no(new No(`the gateway hung up (${String(code)})`)); });
  });
  // It may be lost when nobody waits for it any more.
  lost.catch(() => {});
  const open = new Promise<void>((yes) => { socket.addEventListener("open", () => { yes(); }); });
  socket.addEventListener("error", () => {});
  socket.addEventListener("message", ({ data }) => {
    const answer = JSON.parse(String(data)) as Answer;
    asked.get(answer.id)?.(answer);
  });
  const call: Call = async (method, params) => {
    const id = asked.size + 1;
    const answered = new Promise<Answer>((yes) => { asked.set(id, yes); });
    socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    const { result, error } = await Promise.race([answered, lost]);
    if (error === undefined) return result ?? {};
    const reason = String(error.data?.["reason"] ?? error.message ?? "no reason given");
    throw new No(`the gateway refused ${method}: ${reason}`, reason);
  };
  try {
    await Promise.race([open, lost]);
    if (socket.protocol !== protocol) throw new No("the gateway speaks another protocol");
    return await use(call);
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}

type Attached = { readonly url: string; readonly protocol: string; readonly protocols: readonly string[] };

/** Where the gateway of a home is, with a ticket. What this prints is a credential, so no error repeats it. */
function attached(home: string, limitMs = LIMIT_MS): Promise<Attached> {
  return new Promise((yes, no) => {
    execFile(hermesBin(), ["gateway", "attach", "--json"], { env: { ...process.env, HERMES_HOME: home }, timeout: limitMs }, (failed, stdout) => {
      let said: Partial<Attached> & { readonly message?: string };
      try {
        said = JSON.parse(stdout) as typeof said;
      } catch {
        return no(new No(`hermes gateway attach gave no answer${failed === null ? "" : ` (${String(failed.code ?? failed.signal)})`}`));
      }
      const { url, protocol, protocols, message = "no gateway to attach to" } = said;
      if (url === undefined || protocol === undefined || protocols === undefined) return no(new No(message.split("\n", 1)[0] as string));
      return yes({ url, protocol, protocols });
    });
  });
}
