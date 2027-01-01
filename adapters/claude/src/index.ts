import { linesOf, notLoggedIn, type Adapter, type Agent, type Ask, type Heard, type Printed, type Program, type Turn, type Used } from "@weefco/weef";

const READ_ONLY_TOOLS = "Read,Grep,Glob";
/** The model name of an assistant message that is the program's own text about an error, and no reply of a model. */
const SYNTHETIC = "<synthetic>";
const AT_LIMIT = /hit your\b.*\blimit|usage limit reached|API usage limits|out of usage credits|credit balance is too low|spend limit/iu;
/** How it says that this login is not one, in words that no status carries. */
const LOGGED_OUT = /not logged in|please run \/login/iu;

type Part = Turn["parts"][number];
type Draft = { role: Turn["role"]; parts: Part[]; answered: boolean; inputTokens: number; tokens?: number };

const objectOf = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Readonly<Record<string, unknown>>) : undefined;
const textOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const countOf = (value: unknown): number => (typeof value === "number" ? value : 0);
/** New input of one reply: what it sent afresh, and what it wrote to the cache, which it reports apart and bills as new. */
const newInput = (usage: Readonly<Record<string, unknown>>): number =>
  countOf(usage["input_tokens"]) + countOf(usage["cache_creation_input_tokens"]);
const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? (value as readonly unknown[]) : []);
const textContent = (content: unknown): string => {
  const whole = textOf(content);
  if (whole !== undefined) return whole;
  return listOf(content).flatMap((block) => {
    const text = textOf(objectOf(block)?.["text"]);
    return text === undefined ? [] : [text];
  }).join("");
};

const MODELS = { haiku: "anthropic/haiku", sonnet: "anthropic/sonnet", opus: "anthropic/opus" };

function refuse({ provider, profile, thinking }: Agent): string | undefined {
  if (profile !== undefined) return `claude has no profiles, and "${profile}" is one`;
  if (provider !== undefined && provider !== "anthropic") return `claude serves the anthropic provider only, not "${provider}"`;
  if (thinking === "off" || thinking === "minimal") return `claude has no "${thinking}" effort: it takes low, medium, high, xhigh or max`;
  return undefined;
}

function start({ agent: { model, thinking, title, readOnly, singleCall, maxTurns }, session, args }: Ask): Program {
  const argv: [string, ...string[]] = ["claude", "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "auto"];
  // `--tools` names the built-in ones only, so the MCP servers go as well. It takes several values, and never stands beside an
  // argument that it could swallow. On a model with no automatic mode `--tools` alone grants no permission, so `--allowedTools` repeats them.
  if (singleCall === true || readOnly === true) argv.push("--tools", singleCall === true ? "" : READ_ONLY_TOOLS, "--strict-mcp-config");
  if (readOnly === true) argv.push("--allowedTools", READ_ONLY_TOOLS);
  if (model !== undefined) argv.push("--model", model);
  if (thinking !== undefined) argv.push("--effort", thinking);
  if (title !== undefined) argv.push("--name", title);
  if (maxTurns !== undefined) argv.push("--max-turns", String(maxTurns));
  if (session !== undefined) argv.push("--resume", session);
  // The owner's arguments go last, so they win over the defaults above.
  argv.push(...args);
  // A prompt that begins with a slash is one of its own commands, so a line break keeps its first word a word of the prompt.
  // Background tasks would keep the program open past the step's answer; Claude Code lets `CLAUDE_CODE_EFFORT_LEVEL` win over `--effort`.
  return {
    argv,
    env: {
      CLAUDE_CODE_SESSION_ID: undefined,
      CLAUDECODE: undefined,
      CLAUDE_CODE_CHILD_SESSION: undefined,
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      ...(thinking === undefined ? {} : { CLAUDE_CODE_EFFORT_LEVEL: undefined }),
    },
    before: "\n",
  };
}

/** What a round used by its `result` event. Only the count by model has its subagents in it, and some rounds have none. */
function usedIn(result: Readonly<Record<string, unknown>>): Used | undefined {
  const models = Object.values(objectOf(result["model_usage_since_last_result"]) ?? {}).map((one) => objectOf(one) ?? {});
  if (models.length > 0) {
    const sum = (...keys: readonly string[]): number => models.reduce<number>((all, one) => keys.reduce((so, key) => so + countOf(one[key]), all), 0);
    const input = sum("inputTokens", "cacheCreationInputTokens");
    return { input, all: input + sum("cacheReadInputTokens", "outputTokens") };
  }
  const usage = objectOf(result["usage"]);
  if (usage === undefined) return undefined;
  const input = newInput(usage);
  return { input, all: input + countOf(usage["cache_read_input_tokens"]) + countOf(usage["output_tokens"]) };
}

/** What its `result` event says of the end, or nothing for one it does not name. */
function endOf(result: Readonly<Record<string, unknown>>): Heard["end"] {
  const subtype = textOf(result["subtype"]);
  const isError = result["is_error"] === true;
  if (subtype === "error_max_turns") return { kind: "turn-limit", turns: countOf(result["num_turns"]) };
  if (!isError) return subtype === "success" ? "complete" : undefined;
  const said = textOf(result["result"]) ?? "";
  const listed = listOf(result["errors"]).flatMap((one) => {
    const text = textOf(one);
    return text === undefined ? [] : [text];
  }).join("\n");
  // It says so of a limit that passes by itself, and core takes the words "usage limit" for an account that is used up.
  const detail = (said !== "" ? said : listed !== "" ? listed : subtype ?? "the harness reported an error").replace(" (not your usage limit)", "");
  if (textOf(result["terminal_reason"])?.startsWith("aborted_") === true) return { kind: "interrupted", detail };
  if (result["api_error_status"] === 401 || result["api_error"] === "no_credential" || LOGGED_OUT.test(detail)) return notLoggedIn("run claude auth login", detail);
  const cause = AT_LIMIT.test(detail) ? "quota" as const : causeOf(result);
  return { kind: "model-error", detail, ...(cause === undefined ? {} : { cause }) };
}

/** What stood in the way of the request, in the words that core knows: it asks again after a 503 and a lost connection. */
function causeOf({ api_error_status: status, api_error: kind }: Readonly<Record<string, unknown>>): number | "connection" | undefined {
  // Anthropic's own status for a server that has too much to do.
  if (status === 529) return 503;
  if (typeof status === "number") return status;
  return kind === "connection_failed" ? "connection" : undefined;
}

function hear({ stdout }: Printed): Heard {
  const turns: Draft[] = [];
  /** One API reply comes as several events with the same message id: they are one turn. */
  const replies = new Map<string, Draft>();
  let session: string | undefined;
  let result: Readonly<Record<string, unknown>> | undefined;
  for (const line of linesOf(stdout)) {
    session ??= textOf(line["session_id"]);
    const type = line["type"];
    if (type === "result") {
      result = line;
      continue;
    }
    // An event of a subagent inside is no part of this conversation's turns.
    if (line["parent_tool_use_id"] !== null && line["parent_tool_use_id"] !== undefined) continue;
    if (type === "assistant") {
      const message = objectOf(line["message"]);
      if (message === undefined || message["model"] === SYNTHETIC) continue;
      const id = textOf(message["id"]);
      let reply = id === undefined ? undefined : replies.get(id);
      if (reply === undefined) {
        reply = { role: "assistant", parts: [], answered: true, inputTokens: 0, tokens: 0 };
        if (id !== undefined) replies.set(id, reply);
        turns.push(reply);
      }
      reply.answered &&= line["error"] === undefined && line["is_api_error_message"] !== true;
      for (const block of listOf(message["content"])) {
        const part = objectOf(block);
        if (part === undefined) continue;
        const kind = part["type"];
        if (kind === "text") {
          const text = textOf(part["text"]);
          if (text !== undefined && text !== "") reply.parts.push({ kind: "text", text });
        } else if (kind === "tool_use") reply.parts.push({ kind: "toolCall" });
        else reply.parts.push({ kind: "other" });
      }
      const usage = objectOf(message["usage"]);
      if (usage !== undefined) {
        const input = newInput(usage);
        reply.inputTokens = input;
        reply.tokens = input + countOf(usage["cache_read_input_tokens"]) + countOf(usage["output_tokens"]);
      }
    } else if (type === "user") {
      const content = objectOf(line["message"])?.["content"];
      for (const block of listOf(content)) {
        const part = objectOf(block);
        if (part?.["type"] !== "tool_result") continue;
        turns.push({ role: "tool", parts: [{ kind: "text", text: textContent(part["content"]) }], answered: part["is_error"] !== true, inputTokens: 0 });
      }
    }
  }
  // The `result` event says what this one round used: the last reply takes up the difference, so the sums of the replies are its own.
  // It is no `total`, which is that of the whole session.
  const last = turns.findLast((turn) => turn.role === "assistant");
  const used = result === undefined ? undefined : usedIn(result);
  if (used !== undefined && last !== undefined) {
    const earlier = turns.filter((turn) => turn.role === "assistant" && turn !== last);
    last.inputTokens = Math.max(0, used.input - earlier.reduce((sum, turn) => sum + turn.inputTokens, 0));
    last.tokens = Math.max(0, used.all - earlier.reduce((sum, turn) => sum + (turn.tokens ?? turn.inputTokens), 0));
  }
  const end = result === undefined ? undefined : endOf(result);
  return {
    turns,
    ...(session === undefined ? {} : { session }),
    ...(end === undefined ? {} : { end }),
  };
}

export default {
  name: "claude",
  home: "CLAUDE_CONFIG_DIR",
  program: { name: "claude", install: "install Claude Code: https://code.claude.com/docs/en/setup" },
  door: (_graph: unknown, _home: string | undefined) => ({ models: { defaultModel: null, aliases: MODELS, tiers: {}, providers: {}, forbiddenModels: [] } }),
  refuse,
  start,
  hear,
  keepsMaxTurns: true,
  session: { env: "CLAUDE_CODE_SESSION_ID" },
} satisfies Adapter;
