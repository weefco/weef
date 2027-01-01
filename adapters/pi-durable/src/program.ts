// The program a host runs: one prompt on stdin, one Pi Durable conversation, one JSON line per event on stdout.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { BACKGROUND_CONTEXT as CTX } from "@earendil-works/chord/context";
import { createRegistry, Harness, type AgentChange, type EntryId, type EntryRecord, type ModelRef } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { ExecutionError, Result, ShellExecOptions, ShellExecResult } from "@earendil-works/pi-durable/env";
import type { AssistantMessage, Models, ModelThinkingLevel, ToolResultMessage } from "@earendil-works/pi-ai";
import type { Context } from "@earendil-works/chord/context";
import { notLoggedIn, type ChildDeath } from "@weefco/weef";
import { ModelFailure, NO_MODEL, credentialVariable, modelsFor, redactSecrets, secretFreeEnv } from "./models.ts";

type Args = {
  readonly session: string | undefined;
  readonly store: string;
  readonly model: string | undefined;
  readonly provider: string | undefined;
  readonly thinking: string | undefined;
  readonly maxTurns: number | undefined;
  readonly readOnly: boolean;
  readonly singleCall: boolean;
};

const USAGE = `usage: program.ts --store <dir> [--session <id>] [--provider <p>] [--model <m>] [--thinking <off|minimal|low|medium|high|xhigh|max>] [--max-turns <n>] [--read-only | --single-call]
One prompt on stdin runs one Pi Durable conversation in <store>/<session>.sqlite and prints one JSON line per event.`;

/** Reads the arguments strictly: an unknown word, a missing value or no `--store` ends the program with exit 2 and the usage. */
function parse(): Args {
  let values: {
    readonly session?: string;
    readonly store?: string;
    readonly provider?: string;
    readonly model?: string;
    readonly thinking?: string;
    readonly "max-turns"?: string;
    readonly "read-only"?: boolean;
    readonly "single-call"?: boolean;
    readonly help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: process.argv.slice(2),
      options: {
        session: { type: "string" }, store: { type: "string" }, provider: { type: "string" }, model: { type: "string" },
        thinking: { type: "string" }, "max-turns": { type: "string" }, "read-only": { type: "boolean" },
        "single-call": { type: "boolean" }, help: { type: "boolean" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (thrown) {
    process.stderr.write(`${thrown instanceof Error ? thrown.message : String(thrown)}\n${USAGE}\n`);
    process.exit(2);
  }
  if (values.help === true) {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  }
  if (values.store === undefined || values.store === "") {
    process.stderr.write(`--store <dir> is required\n${USAGE}\n`);
    process.exit(2);
  }
  const maxTurns = values["max-turns"] === undefined ? undefined : Number(values["max-turns"]);
  if (maxTurns !== undefined && (!Number.isInteger(maxTurns) || maxTurns < 1)) {
    process.stderr.write(`--max-turns wants a positive integer\n${USAGE}\n`);
    process.exit(2);
  }
  return {
    session: values.session, store: values.store, provider: values.provider, model: values.model,
    thinking: values.thinking, maxTurns, readOnly: values["read-only"] === true, singleCall: values["single-call"] === true,
  };
}

/** The model the step named: `--provider` with it when the host gave both, else the `provider/id` the word carries. */
function refOf({ model, provider }: Args): ModelRef | undefined {
  if (model === undefined) return undefined;
  const at = provider === undefined ? model.indexOf("/") : -1;
  return at < 1 ? { provider: provider ?? "openai-compatible", modelId: model }
    : { provider: model.slice(0, at), modelId: model.slice(at + 1) };
}

const say = (line: unknown): void => { process.stdout.write(`${JSON.stringify(line)}\n`); };

/** Pi reads a command's output for 100 ms after the shell exits and drops what is still unread: on a busy machine, the
 *  command's last lines. The shell stays open this long so that Pi has read them all. */
const BASH_EXIT_BARRIER_MS = 300;

/** Pi's shell, without any credential in the environment: Pi hands a command the program's whole environment, and an
 *  agent that prints it would put a key into the store. */
class BashBarrierEnv extends NodeExecutionEnv {
  override exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const env = secretFreeEnv({ ...process.env, ...options?.env });
    const shellOptions: ShellExecOptions = { ...options, env, inheritEnv: false };
    if (typeof command !== "string") return super.exec(command, shellOptions, context);
    const barrier = `trap 'sleep ${(BASH_EXIT_BARRIER_MS / 1000).toFixed(3)}' EXIT; `;
    return super.exec(barrier + command, shellOptions, context);
  }
}

/** What one step asks of its agent, as Pi's own `AgentChange` spells it. */
function changeOf({ thinking, maxTurns, readOnly, singleCall }: Args, ref: ModelRef): AgentChange {
  const readers = new Set(["read"]);
  return {
    model: ref,
    cwd: process.cwd(),
    ...(thinking === undefined ? {} : { thinkingLevel: thinking as ModelThinkingLevel }),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(singleCall ? { tools: [] } : readOnly ? { tools: (CodingTools.tools ?? []).filter((tool) => readers.has(tool.name)) } : {}),
  };
}

function turnOfAssistant(message: AssistantMessage): unknown {
  const parts = message.content.flatMap((part) => {
    if (part.type === "text") return [{ kind: "text", text: part.text }];
    if (part.type === "thinking") return [{ kind: "other" }];
    return [{ kind: part.type === "toolCall" ? "toolCall" : "other" }];
  });
  return {
    type: "turn", role: "assistant", parts,
    answered: message.stopReason !== "error",
    provider: message.provider,
    // Pi's `model` is the one the request named; a gateway that answered from another says so in `responseModel`.
    modelId: message.responseModel ?? message.model,
  };
}

function turnOfTool(message: ToolResultMessage): unknown {
  return {
    type: "turn", role: "tool",
    // What the harness says ABOUT a command rides the same content list as the command's own output but is not part
    // of what the child said, so it never reaches the child's round.
    parts: message.content.flatMap((part) => part.type === "text" && !part.text.startsWith("<harness>") ? [{ kind: "text", text: part.text }] : []),
    answered: !message.isError,
  };
}

function turnsOf(entry: EntryRecord): readonly unknown[] {
  if (entry.kind === "pi.assistant") {
    return (entry.model ?? []).flatMap((message) => (message.role === "assistant" ? [turnOfAssistant(message)] : []));
  }
  if (entry.kind === "pi.tool-result") {
    return (entry.model ?? []).flatMap((message) => (message.role === "toolResult" ? [turnOfTool(message)] : []));
  }
  return [];
}

/** Words by which the provider says the account, and not this one request, is at a limit. */
const QUOTA = /usage limit|quota|billing|out of budget|available balance|out of credits|spending limit/iu;

/** Pi Durable's run-failure reason, mapped onto the engine's death ladder; a `model_error` detail is redacted again here. */
function deathOf(reason: string, detail: unknown): ChildDeath {
  const text = redactSecrets(typeof detail === "string" ? detail : detail === undefined ? reason : JSON.stringify(detail));
  switch (reason) {
    case "turn_limit":
      return { kind: "turn-limit", turns: turnCount(text) };
    case "no_model":
      return { kind: "model-error", detail: NO_MODEL };
    case "model_error": {
      const status = /^([45]\d\d)[: ]/u.exec(text);
      if (status !== null && (status[1] === "401" || status[1] === "403")) {
        const variable = credentialVariable();
        return notLoggedIn(variable === undefined ? "the provider refused the key" : `set ${variable} to a key the provider accepts`, text);
      }
      return { kind: "model-error", detail: text, ...(QUOTA.test(text) ? { cause: "quota" as const } : causeOf(text)) };
    }
    default:
      return { kind: "interrupted", detail: `${reason}: ${text}` };
  }
}

/** What a failed request came to, read off Pi's words; 1008 and 1009 are no lost connection. */
function causeOf(detail: string): Pick<Extract<ChildDeath, { kind: "model-error" }>, "cause"> {
  const status = /^([45]\d\d)[: ]/u.exec(detail);
  if (status !== null) return { cause: Number(status[1]) };
  return /^(?:(?:fetch failed|terminated|WebSocket error|Connection error)(?::|$)|Connection error\b|WebSocket closed(?! 100[89])|(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ETIMEDOUT|EPROTO|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH):)/u.test(detail)
    ? { cause: "connection" } : {};
}

/** How many rounds Pi's own words for a turn cap name, and one when they name none. */
function turnCount(detail: string): number {
  const match = /(\d+)\s+turns?/u.exec(detail);
  return match === null ? 1 : Number(match[1]);
}

/** A round's store, conversation and view, with the entries this program has printed already. */
type Conversation = Awaited<ReturnType<Harness["root"]>>;
type Round = {
  readonly harness: Harness;
  readonly conversation: Conversation;
  readonly watch: Awaited<ReturnType<Conversation["watch"]>>;
  readonly printed: Set<EntryId>;
};

async function openRound(models: Models, args: Args, session: string): Promise<Round> {
  mkdirSync(args.store, { recursive: true });
  const storage = await openNodeSqliteStorage(join(args.store, `${session}.sqlite`));
  const registry = createRegistry();
  registry.install(CodingTools);
  const harness = await Harness.open(storage, {
    models,
    registry,
    env: (target) => new BashBarrierEnv({ cwd: target.cwd ?? process.cwd() }),
    // Pi's own retry is off, so a failed request is the round's one death and a killed round is not answered twice.
    settings: () => ({ retry: { enabled: false } }),
  }, CTX);
  const ref = refOf(args) as ModelRef;
  const conversation = await harness.root(CTX, { agent: changeOf(args, ref) });
  say({ type: "session", id: session });
  // Whatever the store holds already belongs to an earlier prompt: only what comes after this line is this round's.
  const printed = new Set((await conversation.context(CTX)).entries.map((entry) => entry.id));
  return { harness, conversation, watch: await conversation.watch(CTX, { min: 200, max: 400 }), printed };
}

/** What the whole session has used by now, from the session's own ledger: new input, and all. */
async function bill(harness: Harness): Promise<void> {
  let input = 0;
  let all = 0;
  for (const one of Object.values((await harness.usage(CTX)).models)) {
    input += one.input + one.cacheWrite;
    all += one.totalTokens;
  }
  say({ type: "total", input, all });
}

/** Everything the store has that this round has not said yet, in the order the store keeps it; each reply has the session's total
 * behind it. */
async function tell(round: Round, entries: readonly EntryRecord[]): Promise<void> {
  for (const entry of entries) {
    if (round.printed.has(entry.id)) continue;
    round.printed.add(entry.id);
    for (const turn of turnsOf(entry)) {
      say(turn);
      if ((turn as { readonly role?: string }).role === "assistant") await bill(round.harness);
    }
  }
}

/** One prompt, from the first token to the death or the answer; the view is watched, and what the watch missed arrives after settlement. */
async function speak(round: Round, prompt: string): Promise<ChildDeath | "complete"> {
  round.watch.start(async (call) => { if (call.kind === "value") await tell(round, call.value.entries); });
  const submission = await round.conversation.submit({ type: "input", content: prompt }, CTX);
  const settled = await submission.wait(CTX);
  await round.watch.stop();
  const view = await round.conversation.context(CTX);
  await tell(round, view.entries);
  if (settled.status !== "done") return deathOf(settled.reason, settled.detail);
  // A correction of its form would not help it: the model had no room left to answer in.
  const last = view.messages.findLast((message): message is AssistantMessage => message.role === "assistant");
  if (last?.stopReason === "length") {
    return { kind: "model-error", detail: `the reply was cut off at the output limit of the model, after ${String(last.usage.output)} tokens` };
  }
  return "complete";
}

async function runRound(models: Models, args: Args, session: string, prompt: string): Promise<ChildDeath | "complete"> {
  const round = await openRound(models, args, session);
  try {
    return await speak(round, prompt);
  } finally {
    await round.watch.stop().catch(() => undefined);
    await round.harness.close(CTX);
  }
}

async function main(): Promise<void> {
  const args = parse();
  const ref = refOf(args);
  if (ref === undefined) { say({ type: "end", end: { kind: "model-error", detail: NO_MODEL, cause: 404 } }); return; }
  const models = await modelsWithKey(ref);
  if (models === undefined) return;
  const session = args.session ?? randomUUID();
  const end = await runRound(models, args, session, readFileSync(0, "utf8"));
  say({ type: "end", end });
}

/** The registry, or the one line that sets it right and the end it is the death of. */
async function modelsWithKey(ref: ModelRef): Promise<Models | undefined> {
  try {
    return await modelsFor(ref, process.env);
  } catch (thrown) {
    if (!(thrown instanceof ModelFailure)) throw thrown;
    say({ type: "end", end: thrown.cause === "login" ? notLoggedIn(thrown.how, thrown.detail) : { kind: "model-error", detail: thrown.detail, cause: thrown.cause } });
    return undefined;
  }
}

main().catch((thrown: unknown) => {
  process.stderr.write(`${thrown instanceof Error ? (thrown.stack ?? thrown.message) : String(thrown)}\n`);
  process.exit(1);
});
