// trace.ts <run>: the published trace of a run in the weef home that WEEF_HOME names, as core gives it, or null while
// there is none. A program of its own so that a test can read the trace of a run of any home.
import { trace } from "@weefco/weef-core";
import { watchRuns } from "../../src/watch.ts";

const kept = watchRuns().look(process.argv[2] ?? "")?.read();
if (kept === undefined) throw new Error("there is no such run");
process.stdout.write(JSON.stringify(trace(kept.document) ?? null));
