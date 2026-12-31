// The adapter of the stand-in, for tests of the host.
import { join } from "node:path";
import { linesOf, type Adapter, type Turn } from "../../src/adapter.ts";

export default {
  name: "standin",
  keepsMaxTurns: false,
  session: { env: "STANDIN_SESSION", meta: "standinSession" },
  refuse: ({ readOnly }) => readOnly === true ? "the stand-in cannot keep an agent to reading (read_only)" : undefined,
  start: ({ agent, session, args }) => ({ argv: [process.execPath, join(import.meta.dirname, "standin.mjs"), agent.key, ...(session === undefined ? [] : [session]), ...args] }),
  skips: (line) => line.startsWith('{"type":"noise"'),
  hear: ({ stdout }) => {
    const lines = linesOf(stdout);
    const turns = lines.flatMap((line): Turn[] => {
      const text = String(line["text"] ?? "");
      if (line["type"] === "reply") return [{ role: "assistant", parts: line["call"] === true ? [{ kind: "toolCall" }] : [{ kind: "text", text }], answered: true, inputTokens: Number(line["tokens"]) }];
      return line["type"] === "result" ? [{ role: "tool", parts: [{ kind: "text", text }], answered: true, inputTokens: 0 }] : [];
    });
    const session = lines.find(({ type }) => type === "session")?.["id"];
    const end = lines.find(({ type }) => type === "end");
    return {
      turns, ...(typeof session === "string" ? { session } : {}),
      ...(end === undefined ? {} : { end: typeof end["error"] === "string" ? { kind: "model-error" as const, detail: end["error"], ...(typeof end["untilMs"] === "number" ? { cause: "limit" as const, untilMs: end["untilMs"] } : {}) } : "complete" as const }),
    };
  },
} satisfies Adapter;
