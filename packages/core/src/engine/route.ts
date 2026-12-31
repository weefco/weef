// Nothing here belongs to a harness: an adapter takes the launch and programs its own knobs with it.
import { DEFAULT_SHAPE, SHAPE_PRESETS, SINGLE_CALL, type AgentNode } from "../grammar/types.ts";
import type { AgentLaunch } from "./adapter.ts";
import { agentPrompt } from "./answer.ts";
import { resolveThinking } from "./reasoning.ts";
import type { ModelSeat } from "./run-state.ts";

/** The default cap for a node that declares no `retry.transient`. */
const DEFAULT_TRANSIENT_RETRIES = 2;

/** The default cap for a node that declares no `retry.bounded`: one. */
const DEFAULT_BOUNDED_RETRIES = 1;

/**
 * The route one step runs on: the model and provider its def names, and the run's seat where it names
 * none — the graph's `defaults` are already baked into the def, and a bare name keeps the seat's provider.
 */
function stepRoute(
  node: { readonly model?: string; readonly provider?: string },
  seat: ModelSeat,
): ModelSeat {
  const { model: named = "", provider } = node;
  if (named === "") return seat;
  if (provider !== undefined && provider !== "") {
    return { provider, modelId: named.startsWith(`${provider}/`) ? named.slice(provider.length + 1) : named };
  }
  const at = named.indexOf("/");
  return at > 0 ? { provider: named.slice(0, at), modelId: named.slice(at + 1) } : { ...seat, modelId: named };
}

export function agentLaunchOf(
  node: AgentNode,
  spawn: { readonly runDir: string; readonly goal: string; readonly workDir: string; readonly inputs: string },
  seat: ModelSeat,
): AgentLaunch {
  // `{}` names no schema: an empty fanout schema falls back to the node's, or the prompt would render
  // no `## Schema` and leave the harvest unchecked.
  const fanoutSchema = node.fanout?.schema;
  const schema = fanoutSchema !== undefined && Object.keys(fanoutSchema).length > 0
    ? fanoutSchema
    : node.schema;
  const rounds = node.max_turns;
  const calls = node.max_api_calls;
  // The tighter bound wins and a tie is the round bound's: a ceiling level with a round bound is the
  // same claim about the same rounds, and the looser reading would lift a cap the author wrote twice over.
  const turnCap = rounds === undefined
    ? calls === undefined ? undefined : { bound: "apiCalls" as const, value: calls }
    : calls === undefined || calls >= rounds
      ? { bound: "turns" as const, value: rounds }
      : { bound: "apiCalls" as const, value: calls };
  return {
    prompt: agentPrompt({
      goal: spawn.goal,
      context: node.context,
      inputs: spawn.inputs,
      workDir: spawn.workDir,
      runDir: spawn.runDir,
      schema,
      builds: node.shape === "build" || node.repo !== undefined,
      effects: node.effects !== undefined && node.effects.length > 0,
      tools: node.read_only !== true && node.mode !== SINGLE_CALL,
    }),
    model: stepRoute(node, seat),
    profile: node.profile,
    title: node.display_title,
    readOnly: node.read_only === true ? true : undefined,
    singleCall: node.mode === SINGLE_CALL ? true : undefined,
    turnCap,
    // A null timeout declines the graph's default and not the wall: the door judges the node's holds by this one too.
    wallS: node.timeout ?? SHAPE_PRESETS[DEFAULT_SHAPE].timeout,
    schema,
    workDir: spawn.workDir,
    maxApiCalls: calls,
    maxInputTokens: node.max_input_tokens,
    transientRetries: node.retry?.transient ?? DEFAULT_TRANSIENT_RETRIES,
    boundedRetries: node.retry?.bounded ?? DEFAULT_BOUNDED_RETRIES,
    thinkingLevel: resolveThinking(node.reasoning),
  };
}