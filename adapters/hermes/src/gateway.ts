import { execFile } from "node:child_process";
import { Unreached, type Session, type Talk } from "@weefco/weef";
import { hermesBin, homeOf, homeOr } from "./homes.ts";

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

const placeOf = ({ home, profile }: Session): string => homeOf(homeOr(home), profile);

/** Gives a session a prompt, which it takes up at once, or after what it is at. Two with the same `id` are one prompt; a
 *  session in the middle of a turn gets nothing and is `busy`, unless the prompt may `queue`. */
export const prompt: Talk["prompt"] = (to, message, queue) => {
  const { id } = to;
  return connected(placeOf(to), async (call) => {
    const { session_id, running } = await call("session.resume", { session_id: id, omit_messages: true });
    if (running === true && !queue) return "busy";
    const said = message();
    if (said === undefined) return "taken";
    try {
      await call("prompt.submit", { session_id, text: said.text, input_id: said.id, queued: true });
    } catch (cause) {
      // It has one of this id already, in other words.
      if (!(cause instanceof No) || cause.reason !== "admission_conflict") throw cause;
    }
    return "taken";
  });
};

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

async function connected<T>(home: string, use: (call: Call) => Promise<T>): Promise<T> {
  const { url, protocol, protocols } = await attached(home);
  const socket = new WebSocket(url, [...protocols]);
  const asked = new Map<unknown, (answer: Answer) => void>();
  let timer: NodeJS.Timeout | undefined;
  const lost = new Promise<never>((_, no) => {
    timer = setTimeout(() => { no(new No(`the gateway did not answer in ${String(LIMIT_MS / 1000)} s`)); }, LIMIT_MS);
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
function attached(home: string): Promise<Attached> {
  return new Promise((yes, no) => {
    execFile(hermesBin(), ["gateway", "attach", "--json"], { env: { ...process.env, HERMES_HOME: home }, timeout: LIMIT_MS }, (failed, stdout) => {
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
