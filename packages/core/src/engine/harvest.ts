// The harvest laws are `answer.ts`'s and the walk over rounds is `evidence.ts`'s; this file holds no
// file handle, since the answer file in a work dir arrives through `Files`.
import type { JsonObject, ReplySchema } from "../grammar/types.ts";
import { isJsonObject } from "../json.ts";
import { extractJson, harvestAnswerFile, harvestOnDeath, harvestStamp, schemaFailedAnswer } from "./answer.ts";
import { saidIn, TEXT_PART, type Harvested, type Turn } from "./evidence.ts";
import type { CancelConversation } from "./fanout.ts";

/** What the engine reads of a run's files; an adapter whose children work elsewhere brings its own. */
export type Files = {
  /** The bytes of a regular file inside the run dir; a path that leaves it, also through a link, holds nothing. */
  readonly read: (path: string) => Buffer | undefined;
  /** How many regular files a work dir holds, at any depth. */
  readonly count: (workDir: string) => number;
  /** The `answer.json` a child left in its work dir and when it was last written. Never through a link, and
   *  never more than `HARVEST_SCAN_MAX_BYTES`. */
  readonly answer: (workDir: string) => { readonly text: string; readonly mtimeMs: number } | undefined;
};

/** `clean` is a round the harness calls complete and `death` any other. */
type HarvestSite = {
  readonly kind: "clean" | "death";
  readonly schema: ReplySchema | undefined;
  /** When the attempt's prompt was admitted (epoch ms): what makes an answer file this attempt's. */
  readonly startedMs: number | undefined;
};

export const cleanSite = (schema: ReplySchema | undefined, startedMs: number | undefined): HarvestSite =>
  ({ kind: "clean", schema, startedMs });

export const deathSite = (schema: ReplySchema | undefined, startedMs: number | undefined): HarvestSite =>
  ({ kind: "death", schema, startedMs });

/** The answer read off the conversation; a dead child's reply is read by the harvest-on-death bar,
 *  because a bare object on its stdout is no harvestable answer. */
export function harvest(turns: readonly Turn[], workDir: string, site: HarvestSite, files: Pick<Files, "answer">): Harvested {
  const capture = saidIn(turns);
  if (site.kind === "death") {
    const fenced = harvestOnDeath(capture, site.schema);
    if (fenced !== undefined) return { capture, answer: fenced, harvestSource: "stdout" };
    const declined = schemaFailedAnswer(capture, site.schema);
    const adopted = adoptedAnswer(site, files.answer(workDir));
    return {
      capture,
      ...(adopted === undefined ? {} : { answer: adopted.answer, harvestSource: "workdir", answerFile: adopted.raw }),
      ...(declined === undefined ? {} : { declinedFenceIssues: declined }),
    };
  }
  const extracted = extractJson(capture);
  return extracted.kind === "answer"
    ? { capture, answer: extracted.value }
    : { capture, refusal: extracted.error };
}

/** A dead child's answer file, adopted only when written no earlier than the attempt began and the
 *  schema has it: no anchor, no adoption. */
function adoptedAnswer(
  { startedMs, schema }: HarvestSite, file: ReturnType<Files["answer"]>,
): { readonly answer: JsonObject; readonly raw: string } | undefined {
  if (startedMs === undefined || file === undefined || file.mtimeMs < startedMs) return undefined;
  const answer = harvestAnswerFile(file.text, schema);
  return answer === undefined ? undefined : { answer, raw: file.text };
}

/**
 * What a straggler had said: the UTF-8 size of its own words, whether any of them was readable, and the object
 * its stdout holds, never a bare list. Only an assistant TEXT part counts, and a cancelled child adopts no disk
 * file.
 *
 * `late` says the child's round ended after its window's deadline. The reply it ended with is left out, because the row
 * records the deadline's moment and not a later one. A round that was cut off without one ends with its prompt or with
 * a command's output, and all it had said stays.
 */
export function stragglerEvidence(turns: readonly Turn[], late: boolean): CancelConversation {
  const spoken = late && turns.at(-1)?.role === "assistant" ? turns.slice(0, -1) : turns;
  const texts = spoken.flatMap((turn) => turn.role !== "assistant" ? []
    : turn.parts.flatMap((part) => part.kind === TEXT_PART ? [part.text] : []));
  const capture = saidIn(spoken);
  const answer = harvestOnDeath(capture);
  return {
    logBytes: texts.reduce((total, text) => total + Buffer.byteLength(text, "utf8"), 0),
    said: texts.some((text) => text.trim() !== ""),
    ...(isJsonObject(answer) ? { harvest: { output: answer,
      remaining: harvestStamp(answer, capture).remaining } } : {}),
  };
}
