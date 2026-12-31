import assert from "node:assert/strict";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { box, from, until } from "./support/box.ts";

test("proof-gated-publish does not claim 'Verification passed' or run publish after the verifier answered ok:false", async () => {
  const at = box({
    "verify#0": { says: { ok: false, evidence: "make test exited 1", summary: "suite red" } },
    "publish#0": { says: { published: true, detail: "published anyway" } },
    "hold_note#0": { says: {} },
  });
  const run = await from(at, "proof-gated-publish", { target: "/tmp/repo", check_cmd: "make test", publish_target: "file:/tmp/out" });
  const held = await at.ok("wait", run);
  const questions = (held.questions ?? []) as readonly { readonly gate: string; readonly question?: string }[];
  const asked = questions.find((one) => one.gate === "approve");
  const claimed = /Verification passed/u.test(asked?.question ?? "");
  if (asked !== undefined) {
    assert.equal((await at.weef("release", run, "approve", "publish")).code, 0);
    await at.ok("wait", run);
  }
  const published = at.calls().some((call) => call.key.startsWith("publish#"));
  assert.deepEqual([claimed, published], [false, false], "the gate claimed the proof passed or the publisher ran after ok:false");
});

test("branch-on-verdict's 'override: ship anyway' runs the ship arm and not the hold arm", async () => {
  const at = box({
    "judge#0": { says: { verdict: "hold", why: "fails the pass rule" } },
    "ship_it#0": { says: { arm: "ship", echo: "shipped" } },
    "escalate#0": { says: { arm: "hold", note: "stopped" } },
    "join#0": { says: { arms_seen: ["ship_it"] } },
  });
  const run = await from(at, "branch-on-verdict", { subject: "the change", rule: "tests pass" });
  const held = await at.ok("wait", run);
  assert.equal(held.status, "held");
  assert.equal((await at.weef("release", run, "hold", "override: ship anyway")).code, 0);
  const done = await at.ok("wait", run);
  const ran = at.calls().map((call) => call.key);
  assert.deepEqual([
    ran.some((key) => key.startsWith("ship_it#")),
    ran.some((key) => key.startsWith("escalate#")),
    done.steps.ship_it?.state,
    done.steps.escalate?.state,
  ], [true, false, "done", "skipped"], `an operator override did not run the ship arm: ${JSON.stringify(done.steps)}`);
});

test("fan-out-audit-census audits every file in the census, one lane per file, under one seat", async () => {
  const files = Array.from({ length: 10 }, (_, n) => `/tmp/in-scope-${String(n)}.txt`);
  const at = box({
    "census#0": { says: { items: files.map((path) => ({ path, reason: "in scope" })), count: files.length, notes: "" } },
    "*": { says: { path: "one file", finding: "judged against the rule", pass: true } },
    "reconcile#0": { says: { expected: 10, answered: 10, missing: [], failed: [], verdict: "clean" } },
  }, { seats: 1 });
  const run = await from(at, "fan-out-audit-census", { scan_root: "/tmp", audit_rule: "every line ends in a newline" });
  const done = await at.ok("wait", run);
  const status = await at.ok("status", run, "--detail");
  const lanes = (status.view.steps as readonly { readonly id: string; readonly items?: readonly { readonly state: string; readonly errorClass?: string }[] }[])
    .find((step) => step.id === "lanes");
  const rows = lanes?.items ?? [];
  const launched = at.calls().filter((call) => call.key.startsWith("lanes#")).length;
  const cancelled = rows.filter((row) => row.errorClass === "cancelled").length;
  assert.deepEqual([done.status, rows.length, cancelled, launched], ["done", files.length, 0, files.length],
    "the fan-out stopped before every file had a lane");
});

test("approve-publish gives both the publish arm and the rewrite arm the draft they act on", async () => {
  const answers = { "draft#0": { says: { artifact_path: "/tmp/DRAFT_ARTIFACT_MARKER.md", summary: "DRAFT_SUMMARY_MARKER" } } };
  const publishAt = box({
    ...answers,
    "publish#0": { says: { published: true, detail: "read back" } },
  });
  const publishRun = await from(publishAt, "approve-publish", { brief: "write the release notes", publish_target: "file:/tmp/notes.md" });
  await publishAt.ok("wait", publishRun);
  assert.equal((await publishAt.weef("release", publishRun, "approve", "publish")).code, 0);
  await publishAt.ok("wait", publishRun);

  const rewriteAt = box({
    ...answers,
    "rewrite#0": { says: { artifact_path: "/tmp/REWRITE_OUT.md", summary: "changed" } },
  });
  const rewriteRun = await from(rewriteAt, "approve-publish", { brief: "write the release notes", publish_target: "file:/tmp/notes.md" });
  await rewriteAt.ok("wait", rewriteRun);
  assert.equal((await rewriteAt.weef("release", rewriteRun, "approve", "rewrite: tighten it")).code, 0);
  await rewriteAt.ok("wait", rewriteRun);

  const sees = (at: ReturnType<typeof box>, prefix: string): readonly boolean[] => {
    const prompt = at.calls().find((call) => call.key.startsWith(prefix))?.prompt ?? "";
    return [prompt.includes("DRAFT_ARTIFACT_MARKER.md"), prompt.includes("DRAFT_SUMMARY_MARKER")];
  };
  assert.match(rewriteAt.calls().find((call) => call.key.startsWith("rewrite#"))?.prompt ?? "", /tighten it/u, "the rewrite does not know what the operator asked for");
  assert.deepEqual([...sees(publishAt, "publish#"), ...sees(rewriteAt, "rewrite#")],
    [true, true, true, true], "an approved arm was not given the draft's artifact_path and summary");
});

test("rubric-repair's repair arm is given the artifact path it is told to rewrite, beside the findings", async () => {
  const at = box({
    "author#0": { says: { artifact: "/tmp/AUTHOR_ARTIFACT_MARKER.md", summary: "first cut" } },
    "rubric#0": { says: { verdict: "findings", findings: ["FINDING_MARKER_1"] } },
    "repair#0": { says: { artifact: "/tmp/REPAIRED.md", addressed: ["FINDING_MARKER_1"] } },
    "rescore#0": { says: { verdict: "pass", findings: [], disagreements: 1 } },
  });
  const run = await from(at, "rubric-repair", { artifact_spec: "a short brief", rubric: "the rubric" });
  await at.ok("wait", run);
  const prompt = at.calls().find((call) => call.key.startsWith("repair#"))?.prompt ?? "";
  assert.deepEqual([prompt.includes("FINDING_MARKER_1"), prompt.includes("AUTHOR_ARTIFACT_MARKER.md")], [true, true],
    "repair is told to rewrite the draft but was not given its artifact path");
});

test("branch-on-verdict's escalate arm is given the judge's reason it is asked to report", async () => {
  const at = box({
    "judge#0": { says: { verdict: "hold", why: "JUDGE_WHY_MARKER_7391" } },
    "escalate#0": { says: { arm: "hold", note: "stopped" } },
    "join#0": { says: { arms_seen: ["escalate"] } },
  });
  const run = await from(at, "branch-on-verdict", { subject: "the change", rule: "tests pass" });
  await at.ok("wait", run);
  assert.equal((await at.weef("release", run, "hold", "stop")).code, 0);
  await at.ok("wait", run);
  const prompt = at.calls().find((call) => call.key.startsWith("escalate#"))?.prompt ?? "";
  assert.ok(prompt.includes("JUDGE_WHY_MARKER_7391"), "escalate was asked for the judge's reason and did not get it");
});

const decision = {
  "intake#0": { says: { is_decision_record: true, already_disposed: false, question: "Ship X?", options: ["ship", "defer"], stakes: "blocked", recommendation: "ship", question_context: "ctx" } },
  "*": { says: { verdict: "open", decision: "ship", new_record_id: "", notes: "n" } },
};

test("decision-park holds on its one operator gate, ask-owner, with a question and options", async () => {
  const at = box(decision);
  const run = await from(at, "decision-park", { record: "/tmp/decision-one" });
  const held = await at.ok("wait", run);
  const ask = ((held.questions ?? []) as readonly { readonly gate: string; readonly question?: string; readonly options?: readonly string[] }[])
    .find((one) => one.gate === "ask-owner");
  assert.deepEqual([ask !== undefined, typeof ask?.question === "string", ask?.options === undefined],
    [true, true, true], `the run stopped at a gate with no question or loose options: ${JSON.stringify(held.questions)}`);
});

test("decision-park's ask-owner takes the free-text ruling and the short 'defer' its question promises", async () => {
  const toAnswer = async (at: ReturnType<typeof box>, run: string): Promise<string> => {
    const first = await at.ok("wait", run);
    const gates = ((first.questions ?? []) as readonly { readonly gate: string }[]).map((one) => one.gate);
    if (gates.includes("gate-is-decision")) {
      assert.equal((await at.weef("release", run, "gate-is-decision", "pass")).code, 0);
      const next = await at.ok("wait", run);
      return String(((next.questions ?? []) as readonly { readonly gate: string }[])[0]?.gate);
    }
    return String(gates[0]);
  };
  const ruling = box(decision);
  const rulingRun = await from(ruling, "decision-park", { record: "/tmp/decision-two" });
  assert.equal(await toAnswer(ruling, rulingRun), "ask-owner");
  const refused = await ruling.weef("release", rulingRun, "ask-owner", "ship");
  assert.equal(refused.code, 0, `ask-owner promised free-text rulings and refused one: ${JSON.stringify(refused.out)}`);

  const deferring = box(decision);
  const deferRun = await from(deferring, "decision-park", { record: "/tmp/decision-three" });
  assert.equal(await toAnswer(deferring, deferRun), "ask-owner");
  const shortened = await deferring.weef("release", deferRun, "ask-owner", "defer");
  assert.equal(shortened.code, 0, `ask-owner told the operator to Pick 'defer' and refused it: ${JSON.stringify(shortened.out)}`);
});

test("test-first-feature-slice does not end done when verify answers verified:false", async () => {
  const at = box({
    "red#0": { says: { red: true, test_files: ["test/a.test.ts"], evidence: "new test fails on missing behavior" } },
    "green#0": { says: { green: true, changed_files: ["src/a.ts"], evidence: "all tests pass" } },
    "verify#0": { says: { verified: false, note: "the suite still fails" } },
  });
  const run = await from(at, "test-first-feature-slice", { repo_dir: "/tmp/repo", slice: "one behavior", test_cmd: "npm test" });
  const done = await at.weef("wait", run);
  assert.notEqual(done.out?.status, "done", `a slice whose verifier said verified:false closed done with exit ${String(done.code)}`);
});

type DetailStep = { readonly id: string; readonly items?: readonly { readonly state: string; readonly errorClass?: string }[] };
const rowsOf = async (at: ReturnType<typeof box>, run: string, stepId: string) => {
  const status = await at.ok("status", run, "--detail");
  const step = (status.view.steps as readonly DetailStep[]).find((one) => one.id === stepId);
  const rows = step?.items ?? [];
  return { rows, cancelled: rows.filter((row) => row.errorClass === "cancelled").length };
};

test("queue-executor and pr-review-light run every item of their fan-out under one seat", async () => {
  const queueAt = box({
    "intake#0": { says: { items: ["1", "2", "3", "4", "5"].map((id) => ({ id, title: `t${id}`, work: `w${id}` })), queue_total: 5 } },
    "*": { says: { id: "1", status: "done", actions: ["a"], receipt: "r" } },
    "verify#0": { says: { verified_ok: ["1", "2", "3", "4", "5"], discrepancies: [] } },
    "tally#0": { says: { total: 5, done: 5, partial: 0, blocked: 0, missing: [], verdict: "done" } },
  }, { seats: 1 });
  const queueRun = await from(queueAt, "queue-executor", { work_queue: "/tmp/q.json", executor_rule: "r", done_contract: "none" });
  const queueDone = await queueAt.ok("wait", queueRun);
  const queueLanes = await rowsOf(queueAt, queueRun, "lanes");
  const queueLaunched = queueAt.calls().filter((call) => call.key.startsWith("lanes#")).length;

  const reviewAt = box({
    "collect#0": { says: { diff_path: "/tmp/d.patch", base: "a", head: "b", files: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"], notes: "6" } },
    "*": { says: { file: "?", findings: [], risk: "low" } },
    "synth#0": { says: { verdict: "approve", must_fix: [], report: "ok" } },
  }, { seats: 1 });
  const reviewRun = await from(reviewAt, "pr-review-light", { repo_dir: "/tmp/r", pr_ref: "origin/x", base_ref: "origin/main" });
  const reviewDone = await reviewAt.ok("wait", reviewRun);
  const reviewLens = await rowsOf(reviewAt, reviewRun, "lens");
  const reviewLaunched = reviewAt.calls().filter((call) => call.key.startsWith("lens#")).length;

  assert.deepEqual([
    queueDone.status, queueLanes.rows.length, queueLanes.cancelled, queueLaunched,
    reviewDone.status, reviewLens.rows.length, reviewLens.cancelled, reviewLaunched,
  ], ["done", 5, 0, 5, "done", 6, 0, 6], "a coverage fan-out cancelled items unstarted");
});

const swarmItems = (count: number) => Array.from({ length: count }, (_, n) => ({ name: `s${n}`, brief: "x".repeat(100) }));

test("swarm-map-reduce refuses a frame of more than 8 items instead of running them all", async () => {
  const at = box({
    "frame#0": { says: { done_predicate: "predicate is done", shape: "partition", selection_rule: "n/a", items: swarmItems(10) } },
    "*": { says: { item: "s", status: "PASS", evidence: ["e"] } },
    "aggregate#0": { says: { dispatched: 10, committed: 10, gaps: [], coverage_complete: true, issue_lines: [], verdict: "pass" } },
    "report#0": { says: { headline: "headline here", table: [], issues: [], gaps: [], verdict: "pass", report_path: "/tmp/r.md" } },
  });
  const run = await from(at, "swarm-map-reduce", { brief: "goal", shape: "partition", rule: "not provided", grounding: "not provided" });
  const done = await at.weef("wait", run);
  const workers = at.calls().filter((call) => call.key.startsWith("workers#")).length;
  assert.deepEqual([done.out?.status, done.out?.steps?.frame?.state, workers], ["failed", "failed", 0],
    "a frame over the 8-item cap was accepted and its workers ran");
});

test("swarm-map-reduce's report takes aggregate's gaps verbatim without failing its schema", async () => {
  const gaps = [{ item: "s2", reason: "failed" }];
  const at = box({
    "frame#0": { says: { done_predicate: "predicate is done", shape: "partition", selection_rule: "n/a", items: swarmItems(2) } },
    "workers#0": { says: { item: "s1", status: "PASS", evidence: ["e1"] } },
    "workers#1": { says: { item: "s2", status: "PASS", evidence: ["e2"] } },
    "aggregate#0": { says: { dispatched: 2, committed: 2, gaps, coverage_complete: false, issue_lines: ["issue: s2"], verdict: "incomplete", recovery: "respawn s2" } },
    "report#0": { says: { headline: "headline here", table: [], issues: ["issue: s2"], gaps, verdict: "incomplete", report_path: "/tmp/r.md" } },
  });
  const run = await from(at, "swarm-map-reduce", { brief: "goal", shape: "partition", rule: "not provided", grounding: "not provided" });
  const done = await at.ok("wait", run);
  const record = JSON.parse(readFileSync(join(at.home, "runs", run, "run", "nodes", "report.json"), "utf8")) as { readonly output?: { readonly gaps?: readonly { readonly item?: string }[] } };
  assert.deepEqual([done.status, done.steps.report?.state, record.output?.gaps?.[0]?.item], ["done", "done", "s2"],
    `a report copying aggregate's gaps verbatim failed its schema: ${JSON.stringify(done.steps.report)}`);
});

test("branch-on-verdict's ship arm claims the judge's verdict only when the judge gave it", async () => {
  const at = box({
    "judge#0": { says: { verdict: "hold", why: "fails the pass rule" } },
    "ship_it#0": { says: { arm: "ship", echo: "shipped" } },
    "join#0": { says: { arms_seen: ["ship_it"] } },
  });
  const run = await from(at, "branch-on-verdict", { subject: "the change", rule: "tests pass" });
  await at.ok("wait", run);
  assert.equal((await at.weef("release", run, "hold", "override: ship anyway")).code, 0);
  await at.ok("wait", run);
  const prompt = at.calls().find((call) => call.key.startsWith("ship_it#"))?.prompt ?? "";
  assert.doesNotMatch(prompt, /The judge returned ship/u, "ship_it was told the judge returned ship after the operator overrode a hold");
});

test("decision-park's README row and prompts promise no self-release or timer default", async () => {
  const readme = readFileSync(join(import.meta.dirname, "../library/general/README.md"), "utf8");
  const row = readme.split("\n").find((line) => line.includes("`decision-park`")) ?? "";
  const at = box(decision);
  const run = await from(at, "decision-park", { record: "/tmp/decision-readme" });
  await at.ok("wait", run);
  assert.equal((await at.weef("release", run, "ask-owner", "defer")).code, 0);
  await at.ok("wait", run);
  const prompt = at.calls().find((call) => call.key.startsWith("capture#"))?.prompt ?? "";
  assert.deepEqual([row.includes("lets go by itself"), prompt.includes("Silence is 'defer'")], [false, false],
    `decision-park still promises a self-release: README row ${JSON.stringify(row)}`);
});

test("decision-park does not ask the owner again about a record that is already decided", async () => {
  const at = box({
    "intake#0": { says: { is_decision_record: true, already_disposed: true, question: "Ship X?", options: ["ship", "defer"], stakes: "s", recommendation: "r", question_context: "closed already" } },
    "*": { says: { verdict: "deferred", decision: "", new_record_id: "", notes: "disposed" } },
  });
  const run = await from(at, "decision-park", { record: "/tmp/dec-closed" });
  const done = await at.ok("wait", run);
  const asked = ((done.questions ?? []) as readonly { readonly gate: string }[]).map((one) => one.gate);
  assert.deepEqual([asked.includes("ask-owner"), done.status, done.steps.capture?.state], [false, "done", "done"],
    `an already disposed record was held for an operator decision: ${JSON.stringify(done.questions)}`);
});

/** The one launch line a graph's description names, and the values it gives. */
const LAUNCH = /LAUNCH: weef run --from general\/([a-z0-9-]+)(?: --values '(\{[^']*\})')?\./u;

test("report-and-verify and sticky-zero-watch reach one handoff folder from every step", async () => {
  const shelf = join(import.meta.dirname, "../library/general");
  for (const name of ["report-and-verify", "sticky-zero-watch"]) {
    const at = box({ "*": { says: { ok: true, root: "handoff", request_path: "handoff/request.json", stale_cleared: true, cleared: true, verified: true, failed_requirements: [], report_excerpt: "x", released: true, ready_value: "ok", note: "n" } } });
    const args = ["run", "--from", `general/${name}`];
    let started = await at.weef(...args);
    if (started.code !== 0 && started.out?.refused?.errorType === "exec_approval_required") {
      const approve = (started.out.refused.commands as readonly { readonly approve: string }[]).map(({ approve: one }) => one).join(",");
      started = await at.weef(...args, "--approve", approve);
    }
    assert.equal(started.code, 0, `${name}: ${JSON.stringify(started.out)}`);
    const run = String(started.out.run);
    const call = await until(
      () => at.calls().find((one) => one.key.startsWith("prepare#")),
      (one) => one !== undefined,
    );
    assert.ok(call !== undefined, `${name}: prepare never ran`);
    const runRoot = join(at.home, "runs", run, "run");
    const doc = JSON.parse(readFileSync(join(shelf, `${name}.json`), "utf8")) as {
      readonly graph: { readonly nodes: readonly { readonly id: string; readonly type?: string; readonly goal?: string; readonly wait?: { readonly until_argv?: readonly string[] } }[] };
    };
    const gate = doc.graph.nodes.find((node) => node.type === "gate");
    const script = gate?.wait?.until_argv?.at(-1) ?? "";
    const dir = /(?:^|\n)dir=([^\s]+)/u.exec(script)?.[1];
    assert.ok(dir !== undefined, `${name}: the gate reads no handoff dir`);
    const gateFolder = resolve(runRoot, dir);
    for (const node of doc.graph.nodes) {
      if (node.goal === undefined) continue;
      const workDir = join(runRoot, "work", node.id);
      const paths = [...node.goal.matchAll(/(?:\.\.\/)+handoff/gu)].map(([path]) => path);
      for (const path of paths) assert.equal(resolve(workDir, path), gateFolder, `${name}/${node.id}: ${path} does not reach the gate's folder`);
    }
    const said = /ROOT = ((?:\.\.\/)+handoff)/u.exec(call.prompt)?.[1];
    assert.ok(said !== undefined, `${name}: prepare was not told where ROOT is: ${call.prompt.slice(0, 200)}`);
    assert.equal(resolve(realpathSync(call.cwd), said), resolve(realpathSync(runRoot), dir), `${name}: prepare's cwd ${call.cwd} and ${said} miss the gate's folder ${gateFolder}`);
    await at.weef("stop", run);
  }
});

test("every graph on the shelf starts from the launch line of its own description, with the values it gives", async () => {
  const shelf = join(import.meta.dirname, "../library/general");
  const names = readdirSync(shelf).filter((file) => file.endsWith(".json")).sort();
  assert.ok(names.length >= 18, `the shelf holds ${String(names.length)} graphs`);
  for (const file of names) {
    const name = file.slice(0, -5);
    const doc = JSON.parse(readFileSync(join(shelf, file), "utf8")) as { readonly meta: { readonly params?: object }; readonly graph: { readonly description: string } };
    const launch = LAUNCH.exec(doc.graph.description);
    assert.ok(launch !== null, `${name}: its description has no launch line`);
    assert.equal(launch[1], name, `${name}: its launch line starts another graph`);
    const values = launch[2] === undefined ? {} : JSON.parse(launch[2]) as Record<string, unknown>;
    assert.deepEqual(Object.keys(values).sort(), Object.keys(doc.meta.params ?? {}).sort(), `${name}: its launch line gives other values than its params`);
    const at = box({ "*": { says: { ok: true } } });
    const args = ["run", "--from", `general/${name}`, ...(launch[2] === undefined ? [] : ["--values", launch[2]])];
    let started = await at.weef(...args);
    if (started.code !== 0 && started.out?.refused?.errorType === "exec_approval_required") {
      const approve = (started.out.refused.commands as readonly { readonly approve: string }[]).map(({ approve: one }) => one).join(",");
      started = await at.weef(...args, "--approve", approve);
    }
    assert.equal(started.code, 0, `${name}: ${JSON.stringify(started.out)}`);
    const run = String(started.out.run);
    await at.weef("wait", run, "--timeout", "5");
    const status = await at.weef("status", run);
    assert.ok(at.calls().length >= 1, `${name}: no agent was asked (${JSON.stringify(status.out).slice(0, 200)})`);
    if (status.out.status !== "done" && status.out.status !== "failed") await at.weef("stop", run);
  }
});
