// The `weef` command cases: each step's scrubbed transcript is captured in order; `%RUN%` stands for the id `weef run` printed.

export const CLI_CASES = [
  { id: "validate-accept", steps: [{ args: ["validate", "parity/run-fixtures/echo-chain/graph.json"] }] },
  { id: "validate-reject", steps: [{ args: ["validate", "parity/mutations/agent-goal--reject-type.json"] }] },
  { id: "validate-two-paths", steps: [{ args: ["validate", "parity/run-fixtures/echo-chain/graph.json", "parity/run-fixtures/linear-chain/graph.json"] }] },
  { id: "validate-missing-file", steps: [{ args: ["validate", "parity/snapshot/pin/does-not-exist.json"] }] },
  { id: "validate-notjson", steps: [{ args: ["validate", "parity/mutations/graph--reject-notjson.json"] }] },
  { id: "validate-unknown-flag", steps: [{ args: ["validate", "--turbo", "parity/run-fixtures/echo-chain/graph.json"] }] },
  { id: "usage-no-subcommand", steps: [{ args: [] }] },
  { id: "usage-unknown-subcommand", steps: [{ args: ["frobnicate"] }] },
  {
    id: "run-done",
    tape: "parity/run-fixtures/echo-chain/script.json",
    steps: [
      { args: ["run", "parity/run-fixtures/echo-chain/graph.json"] },
      { args: ["wait", "%RUN%"] },
    ],
  },
  {
    id: "run-refuses-json-flag",
    tape: "parity/run-fixtures/echo-chain/script.json",
    steps: [{ args: ["run", "--json", "parity/run-fixtures/linear-chain/graph.json"] }],
  },
  {
    id: "run-failed",
    tape: "parity/run-fixtures/schema-refused/script.json",
    steps: [
      { args: ["run", "parity/run-fixtures/schema-refused/graph.json"] },
      { args: ["wait", "%RUN%"] },
    ],
  },
  {
    id: "run-held-answer-resume",
    tape: "parity/run-fixtures/gate-script-release/script.json",
    steps: [
      { args: ["run", "parity/run-fixtures/gate-script-release/graph.json"] },
      { args: ["wait", "%RUN%"] },
      { args: ["release", "%RUN%", "g", "yes"] },
      { args: ["wait", "%RUN%"] },
    ],
  },
  {
    id: "answer-not-found",
    tape: "parity/run-fixtures/echo-chain/script.json",
    steps: [
      { args: ["run", "parity/run-fixtures/echo-chain/graph.json"] },
      { args: ["wait", "%RUN%"] },
      { args: ["release", "%RUN%", "ghost", "x"] },
      { args: ["release", "9999", "g", "x"] },
    ],
  },
  {
    id: "launch-refused",
    steps: [{ args: ["run", "proof/wofs/rework-refused.json"] }],
  },
];
