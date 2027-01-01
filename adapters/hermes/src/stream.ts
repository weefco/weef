import { notLoggedIn, type ChildDeath, type Turn, type Used } from "@weefco/weef";

type Part = Turn["parts"][number];

/** The last line of the stream; a killed process never wrote it. Its tokens are the whole session's so far, and `input` has those
 * in it that came out of the cache or went into it. */
type Result = {
  readonly exit_code: number; readonly text: string; readonly error?: string; readonly session_id: string;
  readonly tokens: { readonly input: number; readonly output?: number; readonly cache_read?: number; readonly cache_write?: number };
};

export type Line = { readonly timestamp?: number } & (
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "tool_use"; readonly name?: string; readonly input?: unknown }
  | { readonly type: "tool_result"; readonly output: string; readonly is_error: boolean }
  | ({ readonly type: "result" } & Result)
  | { readonly type: "system"; readonly model?: string }
);

type Said = { readonly turns: readonly Turn[]; readonly result?: Result };

/** What went into the cache was new to the provider, and what came out of it was not. */
export const usedIn = ({ tokens: { input, output = 0, cache_read: read = 0 } }: Result): Used => ({ input: input - read, all: input + output });

/** A line that is not whole yet, or that something else printed, is no part of the protocol. */
export function lineOf(line: string): Line | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && "type" in value ? value as Line : undefined;
  } catch {
    return undefined;
  }
}

/** The stream marks no request to the model, so a reply is the text and the calls between two tool results; several calls run one
 * after the other read as several replies. */
export function readStream(stdout: string): Said {
  const turns: { role: "assistant" | "tool"; parts: Part[]; answered: boolean; inputTokens: number }[] = [];
  const reply = () => {
    const last = turns.at(-1);
    if (last?.role === "assistant") return last;
    const opened: (typeof turns)[number] = { role: "assistant", parts: [], answered: true, inputTokens: 0 };
    turns.push(opened);
    return opened;
  };
  let result: Result | undefined;
  let text = "";
  const flush = (): void => {
    if (text !== "") reply().parts.push({ kind: "text", text });
    text = "";
  };
  for (const line of stdout.split("\n")) {
    const event = lineOf(line);
    if (event?.type === "text") text += event.text;
    else if (event?.type === "tool_use") {
      flush();
      reply().parts.push({ kind: "toolCall" });
    } else if (event?.type === "tool_result") {
      flush();
      turns.push({ role: "tool", parts: [{ kind: "text", text: event.output }], answered: !event.is_error, inputTokens: 0 });
    } else if (event?.type === "result") result = event;
  }
  // Hermes says the final reply twice, as it streams and in the result. The second is whole also when the stream was
  // cut, but in a turn that failed it is Hermes's own apology and not the model's.
  if (result !== undefined && result.error === undefined && result.text !== "") text = result.text;
  flush();
  if (result === undefined) return { turns };
  const last = turns.findLast(({ role }) => role === "assistant");
  if (last !== undefined && result.error !== undefined) last.answered = false;
  return { turns, result };
}

/** Hermes's own code for a turn that was stopped, by its gateway going down or by somebody's stop. */
const INTERRUPTED = 130;

/** What to do about a round whose Hermes has no login, or no key for the provider of its model. */
const LOG_IN = "set the key of the provider in the environment, or run hermes setup";

/** What Hermes prints for a start that found no provider, or one whose agent could not start. */
const NO_CREDENTIALS = "credentials or agent init failed";

/** What its message says of that: nothing configured at all, none for the provider that is set, a profile with none, or no login. */
const NO_PROVIDER = /no API keys or providers found|no API key was found|no credentials were found|has no model provider set|No LLM provider configured|is not logged into/u;

/** What Hermes says, instead of asking, while every login that it could use is benched after a 429. Three of the four name the end. */
const LIMIT_SENTENCES: readonly RegExp[] = [
  /^Every Anthropic credential is rate-limited for \S+ until (\d{4}-\d{2}-\d{2} \d{2}:\d{2} (?:[A-Za-z]{2,5}|[+-]\d{2}(?::?\d{2})?)); other Claude models remain available \(see `hermes auth list`\)\.$/u,
  /^The Anthropic credential in use is rate-limited for every Claude model \(a credential-wide 429\) until (\d{4}-\d{2}-\d{2} \d{2}:\d{2} (?:[A-Za-z]{2,5}|[+-]\d{2}(?::?\d{2})?))\. Wait for the reset, use a different Anthropic key or login, or switch provider with `hermes model`\.$/u,
  /^Anthropic credentials are rate-limited for \S+; other Claude models remain available \(see `hermes auth list`\)\.$/u,
  /^Provider '[^']+' is set in config\.yaml but (?:its only credential(?: for this address)? is|all \d+ credentials(?: for this address)? are) cooling down after a rate limit \/ quota error \(429\); the next one resets at (\d{4}-\d{2}-\d{2} \d{2}:\d{2} (?:[A-Za-z]{2,5}|[+-]\d{2}(?::?\d{2})?))\. Wait for the reset, add another credential with `hermes auth add [^`]+`, or switch to a different provider with `hermes model`\.$/u,
];

/** The end of a round that found its login at its limit. Hermes names the end to the minute, in the time zone of the machine or in UTC. */
function limitIn(text: string): ChildDeath | undefined {
  for (const line of text.split("\n").map((one) => one.trim())) {
    const said = LIMIT_SENTENCES.map((sentence) => sentence.exec(line)).find((one) => one !== null);
    if (said === undefined) continue;
    const [day, time, zone = ""] = (said[1] ?? "").split(" ");
    const untilMs = Date.parse(`${String(day)}T${String(time)}${/^(?:UTC|GMT)$/u.test(zone) ? "Z" : ""}`) + 60_000;
    return { kind: "model-error", detail: line, cause: "limit", ...(Number.isNaN(untilMs) ? {} : { untilMs }) };
  }
  return undefined;
}

/** What Hermes itself says of the end of a round. Nothing when it never came to say so. `complaint` is what its stderr says besides its own lines. */
export function endOf({ turns, result }: Said, complaint: string): "complete" | ChildDeath | undefined {
  if (result === undefined) return undefined;
  if (result.exit_code === INTERRUPTED) return { kind: "interrupted", detail: result.error ?? "hermes was interrupted" };
  // No login, or no key: it never came to ask a model; other lines may stand before the one with the reason.
  const reason = result.error === NO_CREDENTIALS ? complaint.split("\n").find((line) => NO_PROVIDER.test(line)) : undefined;
  if (reason !== undefined) return notLoggedIn(LOG_IN, reason);
  if (result.error !== undefined && NO_PROVIDER.test(result.error)) return notLoggedIn(LOG_IN, result.error);
  const limit = limitIn(result.error === NO_CREDENTIALS ? complaint : result.error ?? "");
  if (limit !== undefined) return limit;
  // One without a session never came to ask a model.
  if (result.error !== undefined && result.session_id === "") return { kind: "exit", code: result.exit_code, capture: result.error };
  if (result.exit_code === 0) return "complete";
  // The one unfinished turn that Hermes gives no error for is one that used up its `--max-turns`.
  if (result.error === undefined) return { kind: "turn-limit", turns: turns.filter(({ role }) => role === "assistant").length };
  const status = /\b(?:HTTP|error code:?|status(?: code)?:?)\s*([45]\d\d)\b/iu.exec(result.error)?.[1];
  // Its provider turned the key away.
  if (status === "401") return notLoggedIn(LOG_IN, result.error);
  return { kind: "model-error", detail: result.error, ...(status === undefined ? {} : { cause: Number(status) }) };
}

/** What stderr says of a death. Hermes writes the name of the session there in every round, twice, a warning of toolsets that it does not
 *  know, and its hints. */
export const complaintIn = (stderr: string): string => stderr.replace(/^(?:Session: |session_id: |(?:Warning: )?Unknown toolsets: |[ \t]*[\u{1f4a1}\u{26a0}]).*\n?(?:^ {2}\S.*\n?)*/gmu, "");

/** The session of a round. Its id is on stderr from the start, and in the stream only at the end. */
export const sessionIn = (stderr: string): string | undefined => /^Session: (\S+)$/mu.exec(stderr)?.[1];

/** What a person reads of a stream: the words as they came, each call with what it was given, and what came back. */
export function transcript(stdout: string): string {
  let text = "";
  const row = (line: string): void => { text += `${text === "" || text.endsWith("\n") ? "" : "\n"}${line}\n`; };
  for (const line of stdout.split("\n")) {
    const event = lineOf(line);
    if (event?.type === "text") text += event.text;
    else if (event?.type === "tool_use") row(`> ${event.name ?? "tool"} ${event.input === undefined ? "" : JSON.stringify(event.input)}`);
    else if (event?.type === "tool_result") row(`${event.is_error ? "! " : "< "}${event.output}`);
    else if (event?.type === "result" && event.error !== undefined) row(`! ${event.error}`);
  }
  return text;
}
