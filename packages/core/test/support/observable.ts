// Every lane that replays `parity/run-fixtures` judges by this module; it imports nothing from `src/`, so the CLI lane keeps its
// expectations outside the engine.
import { strictDiff } from "./strict-diff.ts";

type Doc = { readonly [key: string]: unknown };

/** Every leaf on which a published trace differs from the reference's recording, prose included; `events_order` and a held run's
 * `runner_exit` are not compared. */
export function diffRecorded(published: Doc, recorded: Doc): string[] {
  const held = recorded["verdict"] === "held" ? { runner_exit: published["runner_exit"] } : {};
  return strictDiff(published, { ...recorded, events_order: [], ...held });
}

/** The code `weef wait` owes each verdict: 2 is a refusal, never a verdict; `pending` (the reference's boot-guard ending) is weef's
 * failure. */
export const EXIT_TABLE: Readonly<Record<string, number>> = { done: 0, partial: 0, held: 0, failed: 1, pending: 1 };
