import { linesOf, notLoggedIn, type Adapter, type ChildDeath, type Heard, type Printed, type Turn } from "@weefco/weef";

type Obj = Readonly<Record<string, unknown>>;
type Part = Turn["parts"][number];

const SESSION_ENV = "PI_SESSION_ID";
const READ_ONLY_TOOLS = "read,grep,find,ls";
/** Words by which the harness says the account, and not this one request, is at a limit. */
const QUOTA = /usage limit|quota|billing|out of budget|available balance|out of credits|spending limit/iu;
/** The events that repeat a message, while it grows or once more at the end, and those of its tools: most of what Pi prints. */
const REPEATS = /^\{"type": ?"(?:message_(?:start|update)|tool_execution_\w+|turn_end|agent_end)"/u;
const STATUS = /^(\d{3})[: ]/u;
/** What Pi writes to stderr, and nothing to stdout, when it does not know the provider of the step. */
const NO_PROVIDER = /^Error: (Unknown provider .*)$/mu;
/** What Pi writes to stderr, and nothing but its session line to stdout, when it has no login. */
const LOGGED_OUT = /^(?:No API key found for the selected model\.|Use \/login to log into a provider)/mu;
/** Pi has no command line that logs in. */
const LOG_IN = "run /login in pi, or set the key of the provider in the environment";

const obj = (value: unknown): Obj | undefined => (typeof value === "object" && value !== null ? (value as Obj) : undefined);
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number => (typeof value === "number" ? value : 0);

const partOf = (part: Obj): Part => {
  if (part["type"] === "text") return { kind: "text", text: str(part["text"]) ?? "" };
  if (part["type"] === "toolCall") return { kind: "toolCall" };
  return { kind: "other" };
};

const partsOf = (message: Obj, keep: (part: Obj) => boolean): readonly Part[] =>
  (Array.isArray(message["content"]) ? message["content"] : []).flatMap((raw) => {
    const part = obj(raw);
    return part === undefined || !keep(part) ? [] : [partOf(part)];
  });

function modelFailure(detail: string): ChildDeath {
  const status = STATUS.exec(detail);
  if (status?.[1] === "401") return notLoggedIn(LOG_IN, detail);
  return { kind: "model-error", detail, ...(QUOTA.test(detail) ? { cause: "quota" as const } : status === null ? {} : { cause: Number(status[1]) }) };
}

/** The stop reasons of a request that brought no reply. */
const FAILED: ReadonlySet<string> = new Set(["error", "aborted"]);

/** Why a reply is none that the agent could end with, or nothing. */
function failureOf(message: Obj, usage: Obj): ChildDeath | undefined {
  const stop = str(message["stopReason"]) ?? "";
  if (FAILED.has(stop)) return modelFailure(str(message["errorMessage"]) ?? stop);
  // A correction of its form would not help it: the model had no room left to answer in.
  return stop === "length" ? { kind: "model-error", detail: `the reply was cut off at the output limit of the model, after ${String(num(usage["output"]))} tokens` } : undefined;
}

const adapter = {
  name: "pi",
  home: "PI_CODING_AGENT_DIR",
  program: { name: "pi", install: "install Pi: https://pi.dev" },
  refuse: ({ profile }) => profile === undefined ? undefined : `pi has no profiles: it cannot be run as profile '${profile}'`,
  start: ({ agent: { model, provider, thinking, title, readOnly, singleCall }, session, args }) => ({
    argv: [
      "pi", "-p", "--mode", "json", ...(session === undefined ? [] : ["--session", session]),
      ...(provider === undefined ? [] : ["--provider", provider]), ...(model === undefined ? [] : ["--model", model]),
      ...(thinking === undefined ? [] : ["--thinking", thinking]), ...(title === undefined ? [] : ["--name", title]),
      ...(singleCall === true ? ["--no-tools"] : readOnly === true ? ["--tools", READ_ONLY_TOOLS] : []), ...args,
    ],
    env: { [SESSION_ENV]: undefined },
  }),
  skips: (line) => REPEATS.test(line),
  hear: ({ stdout, stderr }: Printed): Heard => {
    let session: string | undefined;
    let settled = false;
    let failure: ChildDeath | undefined;
    /** What the calls used that made a summary of the conversation. They are no replies. */
    let summaries = 0;
    const turns: Turn[] = [];
    for (const event of linesOf(stdout)) {
      if (event["type"] === "session" && session === undefined) session = str(event["id"]);
      if (event["type"] === "agent_settled") settled = true;
      if (event["type"] === "compaction_end") summaries += num(obj(obj(event["result"])?.["usage"])?.["totalTokens"]);
      if (event["type"] !== "message_end") continue;
      const message = obj(event["message"]);
      if (message === undefined) continue;
      const role = message["role"];
      if (role === "assistant") {
        const usage = obj(message["usage"]) ?? {};
        const provider = str(message["provider"]);
        // `model` is the one that was asked for, and a gateway may have answered from another.
        const modelId = str(message["responseModel"]) ?? str(message["model"]);
        failure = failureOf(message, usage);
        turns.push({
          role: "assistant",
          parts: partsOf(message, () => true),
          answered: !FAILED.has(str(message["stopReason"]) ?? ""),
          // Pi's `input` leaves out what came from or went to the cache, and what was written to the cache is new input.
          inputTokens: num(usage["input"]) + num(usage["cacheWrite"]),
          tokens: num(usage["totalTokens"]),
          ...(provider === undefined ? {} : { provider }),
          ...(modelId === undefined ? {} : { modelId }),
        });
      } else if (role === "toolResult") {
        turns.push({ role: "tool", parts: partsOf(message, (part) => part["type"] === "text"), answered: message["isError"] !== true, inputTokens: 0 });
      }
    }
    // On the last reply, and not in its `inputTokens`: a budget counts them, and `max_input_tokens` does not.
    const last = turns.findLastIndex(({ role }) => role === "assistant");
    // No request was made. The status of a model that is not there is what core knows such an error by; a login that is
    // missing is said on stderr alone, with nothing on stdout but its session line.
    const unknown = turns.length === 0 ? NO_PROVIDER.exec(stderr)?.[1] : undefined;
    const loggedOut = turns.length === 0 && LOGGED_OUT.test(stderr);
    const end = settled ? (failure ?? "complete")
      : unknown !== undefined ? { kind: "model-error" as const, detail: unknown, cause: 404 }
      : loggedOut ? notLoggedIn(LOG_IN, stderr)
      : undefined;
    return {
      ...(session === undefined ? {} : { session }),
      turns: summaries === 0 ? turns : turns.map((turn, at) => at === last ? { ...turn, tokens: (turn.tokens ?? 0) + summaries } : turn),
      ...(end === undefined ? {} : { end }),
    };
  },
  keepsMaxTurns: false,
  session: { env: SESSION_ENV },
} satisfies Adapter;

export default adapter;
