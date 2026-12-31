# The graphs that ship with weef

Each file here is a graph to start from, named `general/<file>`. They come from hermes-workflows, under the
same MIT licence as weef. This shelf is only read: to change one, save your copy under a name of its own.

```sh
weef library general/blind-council   # what it does, and the values that it needs
weef run --from general/blind-council --values '{"question": "...", "artifact": "..."}'
```

No graph here names a model. Each value that a launch has to give is in the `params` of its graph and in its description.

| To review or verify | |
|---|---|
| `pr-review-light` | a second look at an open pull request |
| `blind-council` | several judges who do not see each other, and a synthesis that keeps the dissent |
| `test-first-feature-slice` | one behaviour: a failing test, the code, and a check by somebody else |
| `rubric-repair` | something that has to meet a written rubric, with one repair at most |
| `receipt-join-verdict` | one verdict out of the receipts of several producers |
| `fan-out-audit-census` | an audit of many files with an honest count |

| To decide or publish | |
|---|---|
| `decision-park` | one decision, held on a gate until a person rules |
| `approve-publish` | nothing is published before somebody says yes |
| `branch-on-verdict` | a judge's answer picks what happens next |
| `proof-gated-publish` | no publishing without a fresh proof |
| `report-and-verify` | wait at no cost for a report that comes later, then check it |

| To work through many things | |
|---|---|
| `issue-triage` | one rule, applied to a queue |
| `queue-executor` | the open items of a queue, done side by side with receipts |
| `streaming-consolidate` | results that are taken in as they come |
| `swarm-map-reduce` | a goal cut into slices and brought together in one table |
| `bulk-transform` | the same change in many files |
| `sticky-zero-watch` | a marker that has to stay clear for several looks in a row |
