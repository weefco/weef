import { type JsonObject, expect, needs, status, spawned, promptOf, inputsOf, rowNote } from "../evidence.ts";
import { waveRows, proof } from "../laws.ts";

export const suite = proof((e, fails, unmet) => {
  needs(unmet, status(e, "seed") === "done", "`seed` commits the list the wave reads", rowNote(e, "seed"));
  waveRows(e, "fan").forEach((row, index) => {
    const word = String((row["item"] as JsonObject)["word"]);
    const goal = promptOf(e, `fan.${String(index)}`);
    expect(fails, !spawned(e, `fan.${String(index)}`) || (goal.includes(`${word}.txt`) && goal.includes(`item-${String(index)}`)),
      `item ${String(index)}'s goal is rendered with its own item and index`, goal.slice(0, 200));
  });
  needs(unmet, spawned(e, "sum"), "every item lands, so the wave has answers to hand on", rowNote(e, "fan"));
  return { items: inputsOf(e, "sum")["fan.items"] ?? null };
});
