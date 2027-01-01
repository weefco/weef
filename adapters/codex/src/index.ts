import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { linesOf, notLoggedIn, type Adapter, type Agent, type Ask, type ChildDeath, type Heard, type Printed, type Program, type Session, type Turn, type Used } from "@weefco/weef";

const PROVIDER = "openai-codex";

/** The event types that run a tool: they open a call on `item.started` and close it on `item.completed`. */
const TOOL_ITEMS = new Set(["command_execution", "mcp_tool_call", "collab_tool_call", "file_change", "web_search"]);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** What a tool item said: a command's output, or the text blocks of an MCP result. */
const resultText = (item: Readonly<Record<string, unknown>>): string => {
  if (typeof item.aggregated_output === "string") return item.aggregated_output;
  const result = isRecord(item.result) ? item.result : undefined;
  const content = result !== undefined && Array.isArray(result.content) ? result.content : [];
  return content.map((block) => (isRecord(block) && typeof block.text === "string" ? block.text : "")).join("");
};

const refuse = ({ provider, singleCall }: Agent): string | undefined => {
  if (singleCall === true) return "codex always has its shell, so an agent without tools (single_call) is refused";
  return provider === undefined || provider === PROVIDER ? undefined : `codex serves the provider ${PROVIDER} only, not "${provider}"`;
};

// The sandbox holds the shell only. A server that the owner has approved beforehand would still write, and no switch but
// `--ignore-user-config` leaves it out, so an agent that only reads does without the rest of his config as well.
const READS = ["-s", "read-only", "--ignore-user-config", "--disable", "apps", "--disable", "plugins"];

// The owner's arguments go before `resume`, which takes fewer of them.
const start = ({ agent: { model, profile, readOnly, thinking }, session, args }: Ask): Program => ({
  argv: [
    "codex", "exec", "--json", "--skip-git-repo-check", ...(readOnly === true ? READS : ["--approve-for-me"]),
    ...(model === undefined ? [] : ["-m", model]), ...(profile === undefined ? [] : ["-p", profile]),
    // codex words "no reasoning" as `none`.
    ...(thinking === undefined ? [] : ["-c", `model_reasoning_effort="${thinking === "off" ? "none" : thinking}"`]),
    ...args, ...(session === undefined ? [] : ["resume", session]), "-",
  ],
  env: { CODEX_THREAD_ID: undefined },
});

const worked = (item: Readonly<Record<string, unknown>>): boolean =>
  item.status === "completed" && (typeof item.exit_code !== "number" || item.exit_code === 0);

/** A `turn.failed` error as the model error death: the harness wraps its cause as JSON in `error.message`. */
const failure = (error: unknown): ChildDeath => {
  const raw = isRecord(error) && typeof error.message === "string" ? error.message : JSON.stringify(error ?? null);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  const outer = isRecord(parsed) ? parsed : undefined;
  const inner = outer !== undefined && isRecord(outer.error) ? outer.error : outer;
  const words = inner !== undefined && typeof inner.message === "string" ? inner.message : raw;
  const plain = /unexpected status (\d{3})\b/u.exec(raw);
  const status = outer !== undefined && typeof outer.status === "number" ? outer.status : plain === null ? undefined : Number(plain[1]);
  if (status === 401 || /not logged in|run `?codex login`?/iu.test(raw)) return notLoggedIn("run codex login", words);
  // `usage_limit_reached` is the type that its provider gives an account at a limit. A plain rate limit goes away by itself.
  const isAtLimit = /usage[_ ]limit|insufficient_quota|out of credits|quota exceeded/iu.test(raw);
  return { kind: "model-error", detail: words, ...(isAtLimit ? { cause: "quota" as const } : status === undefined ? {} : { cause: status }) };
};

/** A count of the whole thread so far, whose input includes what came from the cache. */
const usedOf = (usage: Readonly<Record<string, unknown>>): Used => {
  const input = num(usage.input_tokens);
  return { input: Math.max(0, input - num(usage.cached_input_tokens)), all: input + num(usage.output_tokens) };
};

/** The folders that the file of a session may be in. Its id starts with the milliseconds it was made at, and the folder has the date
 *  on the clock of the owner, which may be a day off. */
const foldersOf = (id: string): readonly string[] => {
  const at = Number.parseInt(id.replaceAll("-", "").slice(0, 12), 16);
  return Number.isNaN(at) ? [] : [0, -1, 1].map((days) => new Date(at + days * 86_400_000).toISOString().slice(0, 10).replaceAll("-", "/"));
};

/** What a session has used by its own file, where Codex adds up after each reply: a round that failed or was ended prints none of it. */
const used = ({ id, home }: Session): Used | undefined => {
  for (const day of foldersOf(id)) {
    try {
      const folder = join(home ?? join(homedir(), ".codex"), "sessions", day);
      const name = readdirSync(folder).find((one) => one.endsWith(`-${id}.jsonl`));
      if (name === undefined) continue;
      const counts = readFileSync(join(folder, name), "utf8").split("\n").filter((line) => line.includes('"type":"token_count"'));
      return linesOf(counts.join("\n")).flatMap(({ payload }) => {
        const info = isRecord(payload) ? payload.info : undefined;
        return isRecord(info) && isRecord(info.total_token_usage) ? [usedOf(info.total_token_usage)] : [];
      }).at(-1);
    } catch {
      // No session was made on that day, or it cannot be read.
    }
  }
  return undefined;
};

// A reply is the text and the calls between two results of tools. A tool item starts as a call and ends as a result.
const hear = ({ stdout }: Printed): Heard => {
  const turns: Turn[] = [];
  let parts: Turn["parts"][number][] = [];
  const flush = (): void => {
    if (parts.length === 0) return;
    turns.push({ role: "assistant", parts, answered: true, inputTokens: 0 });
    parts = [];
  };
  let session: string | undefined;
  let total: Used | undefined;
  let end: Heard["end"];
  for (const event of linesOf(stdout)) {
    const type = event.type;
    if (type === "thread.started" && typeof event.thread_id === "string") session = event.thread_id;
    if (type === "item.started" || type === "item.completed") {
      const item = event.item;
      if (!isRecord(item) || typeof item.type !== "string") continue;
      if (item.type === "agent_message") {
        if (type === "item.completed") parts.push({ kind: "text", text: typeof item.text === "string" ? item.text : "" });
      } else if (TOOL_ITEMS.has(item.type)) {
        if (type === "item.started") parts.push({ kind: "toolCall" });
        else {
          flush();
          const said = resultText(item);
          turns.push({ role: "tool", parts: said === "" ? [] : [{ kind: "text", text: said }], answered: worked(item), inputTokens: 0 });
        }
      }
      // `reasoning` and `error` items are neither a reply nor a result.
    }
    if (type === "turn.completed") {
      flush();
      end = "complete";
      if (isRecord(event.usage)) total = usedOf(event.usage);
    }
    if (type === "turn.failed") end = failure(event.error);
  }
  flush();
  return { ...(session === undefined ? {} : { session }), turns, ...(total === undefined ? {} : { total }), ...(end === undefined ? {} : { end }) };
};

const adapter = { name: "codex", home: "CODEX_HOME", program: { name: "codex", install: "install Codex: https://developers.openai.com/codex/cli" }, refuse, start, hear, used, keepsMaxTurns: false, session: { env: "CODEX_THREAD_ID", meta: "threadId" } } satisfies Adapter;

export default adapter;
