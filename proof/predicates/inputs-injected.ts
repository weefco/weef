import { expect, inputsOf, sameJson } from "../evidence.ts";
import { proof } from "../laws.ts";

export const suite = proof((e, fails) => {
  // The prompt is weef's, so the law needs nothing from the model that reads it.
  const told = inputsOf(e, "n");
  expect(fails, sameJson(told, { "e.alpha": "one" }), "the declared ref is the whole of `n`'s Inputs, read off `e`'s record", told);
  return { told };
});
