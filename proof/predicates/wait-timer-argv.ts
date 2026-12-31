import { type JsonObject, expect, needs, status, outputOf, field, record, errorText, spawned, rowNote, sameJson } from "../evidence.ts";
import { proof } from "../laws.ts";

export const suite = proof((e, fails, unmet) => {
  // The published trace leaves out a gate's `waited_s` and `attempt`; the record keeps them.
  const gateOut = (id: string) => (record(e, id)?.["output"] ?? {}) as JsonObject;
  const waited = gateOut("timer")["waited_s"];
  expect(fails, status(e, "timer") === "done" && gateOut("timer")["answer"] === "timer" && Number(waited) >= 2,
    "a timer gate answers `timer` once it has held its wait", gateOut("timer"));
  expect(fails, status(e, "never") === "failed" && errorText(e, "never").includes("wait: timed out"),
    "an impossible probe dies of its own timeout and never approves", rowNote(e, "never"));
  expect(fails, field(e, "never", "answer") === null && field(e, "never", "wait") === "timeout",
    "the timeout record carries a null answer and the wait that expired", outputOf(e, "never") ?? null);
  const check = gateOut("check");
  expect(fails, (status(e, "check") === "done") === (check["last_exit"] === 0), "the probe's exit code is what opens a check gate", check);
  // The probe asks for any bytes at all under `work/writer`, so the file's name and text are the model's.
  const wrote = (e.nodes["writer"]?.files ?? []).some((file) => file.bytes > 0);
  if (needs(unmet, wrote && status(e, "writer") === "done", "`writer` writes a file and answers", rowNote(e, "writer"))) {
    expect(fails, status(e, "check") === "done" && check["answer"] === "check" && Number(check["attempt"]) >= 1,
      "the check gate opens on the file its probe waits for, and counts its probes", check);
    const joined = { check: "check", ready: field(e, "writer", "ready") ?? null, timer: "timer" };
    expect(fails, status(e, "join") === "done" && sameJson(outputOf(e, "join"), joined),
      "the terminal join must carry every parent that settled, under its label", outputOf(e, "join") ?? null);
    expect(fails, spawned(e, "tell"), "the lane past the join must run", status(e, "tell"));
  }
  return { waited_s: waited ?? null, attempt: check["attempt"] ?? null };
});
