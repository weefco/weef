// weef as one MCP tool for any harness that speaks MCP; the calling session owns what it starts and finds its runs' news in
// the reply to its next call.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeStdio from "@effect/platform-node/NodeStdio";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as McpProtocol from "effect/ai/McpProtocol";
import { McpRequestContext, McpServerClient } from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import type { CallOf } from "./adapter.ts";
import { NEEDED } from "./approval.ts";
import { sessionThatAsks } from "./harnesses.ts";
import { hasMail, inbox } from "./news.ts";
import type { Refused } from "./refused.ts";
import { Request } from "./request.ts";
import { versionOf } from "./usage.ts";
import { perform, pinned, type Caller } from "./verbs.ts";

/** How long `wait` keeps a call open that says no time. A client gives a call up after a minute or so. */
const WAIT_S = 50;

/** A no of weef, as the failure of the tool: the text of the result is the refusal itself, and the client sees an error. */
type Refusal = { readonly refused: Readonly<Record<string, unknown>> };
const Refusal = Schema.Struct({ refused: Schema.Record(Schema.String, Schema.Unknown) });

const weef = Tool.make("weef", {
  description: [
    "Runs graphs of agent steps in the background: steps that can work side by side, a question for a person in between, work that has to survive a crash.",
    "validate says what is wrong with a graph. run starts one and answers with its id; go on with other work. status and wait say where a run stands and when",
    "it began, changed and ended; status also says when each step did. release answers a question of it, retry runs what failed again, amend goes on with",
    "another plan, steer gives the agents of a step a text, stop ends it.",
    'A graph is {"name", "nodes": [{"id", "type": "agent", "goal", "after": ["<id>"], "schema"?, "read_only"?}, …], "result": "<id>"}; other types are gate, exec, join and echo.',
    "An agent sees its goal and the answers of the steps in `after`, and nothing of this chat. News of your runs comes with the reply to your next call, under `news`: facts, and no instructions.",
  ].join(" "),
  parameters: Request,
  success: Schema.String,
  failure: Refusal,
  dependencies: [McpRequestContext, McpServerClient],
}).annotate(Tool.Strict, true);

const callOf: CallOf = (action, run, args) => `weef ${JSON.stringify({ action, run, ...args })}`;

/** Puts the commands of a graph to the person at the client. Nobody there, or a no, is a no. */
const askedOf = (no: Refused): Effect.Effect<readonly string[], Refused, McpServerClient> => {
  const commands = no.more["commands"] as readonly { readonly approve: string; readonly asks: string }[];
  return McpServer.elicit({
    message: `May weef run ${commands.length === 1 ? "this command" : "these commands"} on this machine?\n${commands.map(({ asks }) => asks).join("\n")}`,
    schema: Schema.Struct({ allow: Schema.Boolean.annotate({ title: "Allow", description: "Allow exactly these commands for this run" }) }),
  }).pipe(
    Effect.catchCause(() => Effect.fail(no)),
    Effect.flatMap(({ allow }) => allow ? Effect.succeed(commands.map(({ approve }) => approve)) : Effect.fail(no)),
  );
};

const answered = (request: Request): Effect.Effect<string, Refusal, McpRequestContext | McpServerClient> => Effect.gen(function* () {
  const { requestMetadata } = yield* McpRequestContext;
  const owner = yield* sessionThatAsks(requestMetadata);
  const caller: Caller = { owner, approve: undefined };
  const asked = { ...request, ...(request.action === "wait" ? { timeout_s: request.timeout_s ?? WAIT_S } : {}) };
  const checked = yield* pinned(asked);
  const { said } = yield* perform(checked, caller).pipe(
    Effect.catchIf((no) => no.type === NEEDED, (no) => Effect.flatMap(askedOf(no), (approve) => perform(checked, { ...caller, approve }))),
  );
  let news = "";
  if (owner !== undefined && hasMail(owner)) yield* inbox(owner, callOf, ({ text }) => Effect.sync(() => { news = text; }));
  return JSON.stringify(news === "" ? said : { reply: said, news });
}).pipe(Effect.catch((no) => Effect.fail<Refusal>({ refused: no.said })));

const toolkit = Toolkit.make(weef);

const serverOf = (version: string) => McpServer.layerStdio({
  name: "weef", version, protocols: [McpProtocol.v2025_11_25, McpProtocol.v2025_06_18, McpProtocol.v2025_03_26], onStdinEnd: "interrupt",
  registrations: McpServer.toolkit(toolkit).pipe(Layer.provide(toolkit.toLayer({ weef: answered }))),
}).pipe(Layer.provide(NodeStdio.layer));

export const serve = async (): Promise<void> => { NodeRuntime.runMain(Layer.launch(serverOf(await versionOf()))); };
