// The adapter of the scripted harness, for tests of the host: its program plays the tape of a fixture's `script.json`,
// in the same format, and prints one JSON object per line (scripted.mjs).
import { join } from "node:path";
import { linesOf, type Adapter, type Heard, type Turn } from "../../src/adapter.ts";

type Part = Turn["parts"][number];

export default {
  name: "scripted",
  keepsMaxTurns: true,
  refuse: ({ readOnly }) =>
    readOnly === true ? "the scripted harness cannot keep an agent to reading (read_only)" : undefined,
  start: ({ agent, session, args }) => ({
    argv: [
      process.execPath, join(import.meta.dirname, "scripted.mjs"), agent.key,
      ...(session === undefined ? [] : ["--session", session]),
      ...(agent.model === undefined ? [] : ["--model", agent.model]),
      ...(agent.provider === undefined ? [] : ["--provider", agent.provider]),
      ...(agent.thinking === undefined ? [] : ["--thinking", agent.thinking]),
      ...(agent.maxTurns === undefined ? [] : ["--max-turns", String(agent.maxTurns)]),
      ...args,
    ],
  }),
  hear: ({ stdout }): Heard => {
    const lines = linesOf(stdout);
    const turns: Turn[] = [];
    let session: string | undefined;
    let end: Heard["end"];
    for (const line of lines) {
      if (line["type"] === "session" && typeof line["id"] === "string") session = line["id"];
      else if (line["type"] === "reply") {
        const parts: Part[] = [];
        if (typeof line["text"] === "string") parts.push({ kind: "text", text: line["text"] });
        if (line["call"] === "tool") parts.push({ kind: "toolCall" });
        // A round that is the child's death is no tool call it chose, and core counts tool calls as work it did.
        else if (line["call"] === "death") parts.push({ kind: "other" });
        if (typeof line["spend"] === "number") parts.push({ kind: "text", text: `\n\nwof:spend ${String(line["spend"])}` });
        const tokens = Number(line["tokens"] ?? 0);
        turns.push({
          role: "assistant", parts, answered: line["answered"] !== false, inputTokens: tokens, tokens,
          ...(typeof line["provider"] === "string" ? { provider: line["provider"] } : {}),
          ...(typeof line["model"] === "string" ? { modelId: line["model"] } : {}),
        });
      } else if (line["type"] === "result") {
        turns.push({ role: "tool", parts: [{ kind: "text", text: String(line["text"] ?? "") }], answered: line["answered"] !== false, inputTokens: 0 });
      } else if (line["type"] === "end") {
        end = typeof line["error"] === "string" ? { kind: "model-error", detail: line["error"] }
          : typeof line["turns"] === "number" ? { kind: "turn-limit", turns: line["turns"] } : "complete";
      }
    }
    return { turns, ...(session === undefined ? {} : { session }), ...(end === undefined ? {} : { end }) };
  },
} satisfies Adapter;
