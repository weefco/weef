import { needs, spawned, rowNote } from "../evidence.ts";
import { waveRows, proof } from "../laws.ts";

export const suite = proof((e, _fails, unmet) => {
  const cut = waveRows(e, "fan").findIndex((row, index) => row["error_class"] === "cancelled" && spawned(e, `fan.${String(index)}`));
  needs(unmet, cut >= 0, "an item is still running when the quorum's window closes", rowNote(e, "fan"));
  return { evidence: waveRows(e, "fan")[cut]?.["cancel_evidence"] ?? null };
});
