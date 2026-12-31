// For any graph and any step that fails, the amend call that the news offers names only a field the step has, and the call is
// taken once that field carries a real value; a step with nothing a call could change is offered none. The graphs are generated
// shapes and the runs go through the host's own door, so what is checked is the text and the acceptance an owner would meet.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { gauntletCase, rng } from "../../core/test/support/gen.ts";
import { box, client, driversOf, until } from "./support/box.ts";

type Def = Readonly<Record<string, unknown>>;
type Call = {
  readonly action?: unknown;
  readonly run?: unknown;
  readonly patch?: { readonly nodes?: Readonly<Record<string, Readonly<Record<string, unknown>>>> };
};
type Amend = { readonly line: string; readonly named: string | undefined; readonly edit: string | undefined; readonly call: Call };
type Case = {
  readonly graph: Readonly<Record<string, unknown>>;
  readonly okId: string;
  readonly nodes: ReadonlyMap<string, { readonly kind: string; readonly def: Def }>;
  readonly failed: readonly string[];
  readonly asking: readonly string[];
};

const CASES = 20;
const SEEDS_FROM = 4_100;
/** One kind per case position beyond the first and last, so every failing kind appears in many cases and every case has a join. */
const FAILING = ["agent", "exec", "gate-wait", "gate-ask", "echo-publish"] as const;

function build(): Case[] {
  const out: Case[] = [];
  for (let at = 0; at < CASES; at += 1) {
    const seed = SEEDS_FROM + at;
    const draw = rng(seed ^ 0x5bd1_e995);
    const size = 3 + draw.int(4);
    const generated = gauntletCase(seed, size);
    const raw = (generated.graph["nodes"] ?? []) as readonly Def[];
    const okId = String(raw[0]?.["id"] ?? "n0");
    // A gate that asks a person holds the run, so every other failure is a notice of its own, as the owner meets it while the
    // run goes on; a run that ends at once names its failed steps only in its end line, with no call for each. Every case holds
    // one, and the middle positions take the other kinds in turn so each appears in many cases.
    const middle = raw.length - 2;
    const middleKinds = Array.from({ length: middle }, (_v, pos) => FAILING[(at + pos) % FAILING.length] ?? "agent");
    if (!middleKinds.includes("gate-ask") && middleKinds.length > 0) middleKinds[middleKinds.length - 1] = "gate-ask";
    const defs: { readonly id: string; readonly kind: string; readonly def: Def }[] = [];
    raw.forEach((node, pos) => {
      const id = String(node["id"] ?? `n${String(pos)}`);
      const kind = pos === 0 ? "echo-ok" : pos === raw.length - 1 ? "join" : middleKinds[pos - 1] ?? "agent";
      const earlier = Array.isArray(node["after"]) ? node["after"].map(String) : [];
      const after = pos === 0 ? [] : earlier.filter((one) => one === okId);
      const dependOnOk = after.length === 0 ? {} : { after };
      const def: Def = kind === "echo-ok" ? { id, type: "echo", output: { ok: 1 } }
        : kind === "agent" ? { id, type: "agent", goal: `Do ${id}.`, retry: { transient: 0, bounded: 0 }, ...dependOnOk }
        : kind === "exec" ? { id, type: "exec", argv: ["/usr/bin/false"], ...dependOnOk }
        : kind === "gate-wait" ? { id, type: "gate", wait: { until_argv: ["/usr/bin/false"], every_s: 0.05, timeout_s: 0.2 }, ...dependOnOk }
        : kind === "gate-ask" ? { id, type: "gate", question: `Hold ${id}?`, options: ["ok", "stop"], ...dependOnOk }
        : kind === "echo-publish" ? { id, type: "echo", publishes: true, output: { info: true }, ...dependOnOk }
        : { id, type: "join", after: [okId], keys: { result: `${okId}.missing` }, wait: "any" };
      defs.push({ id, kind, def });
    });
    const graph: Record<string, unknown> = { name: String(generated.graph["name"] ?? "shape"), nodes: defs.map(({ def }) => def) };
    if (typeof generated.graph["concurrency"] === "number") graph["concurrency"] = generated.graph["concurrency"];
    out.push({
      graph, okId,
      nodes: new Map(defs.map(({ id, kind, def }) => [id, { kind, def }] as const)),
      failed: defs.filter(({ kind }) => kind !== "echo-ok" && kind !== "gate-ask").map(({ id }) => id),
      asking: defs.filter(({ kind }) => kind === "gate-ask").map(({ id }) => id),
    });
  }
  return out;
}

const AMEND_LINE = /^To change (?:it|its (\w+)) and run it again(?:, edit (\w+) in the call before sending)?: ask (\{.*\})$/u;

/** The amend call of a failed step's block, with the field its sentence names and the field it says to edit; none when the news offers no call. */
function amendOf(block: string): Amend | undefined {
  const line = block.split("\n").find((one) => one.startsWith("To change "));
  if (line === undefined) return undefined;
  const got = AMEND_LINE.exec(line);
  assert.ok(got !== null, line);
  return { line, named: got[1], edit: got[2], call: JSON.parse(got[3] ?? "") as Call };
}

/** The field an amendment changes for this step, and whether the news asks the owner to edit it first; none when nothing could change. */
function fieldOf(def: Def): { readonly name: string; readonly edit: boolean } | undefined {
  switch (def["type"]) {
    case "agent": return { name: "goal", edit: false };
    case "exec": return { name: "argv", edit: false };
    case "gate": return def["wait"] === undefined ? undefined : { name: "wait", edit: true };
    case "join": return def["keys"] === undefined ? undefined : { name: "keys", edit: true };
    default: return undefined;
  }
}

/** The call's patch with the placeholder of its one named field replaced by a value that would let the step work. */
function filledPatch(call: Call, id: string, field: string, def: Def, okId: string): Record<string, unknown> {
  const copy = structuredClone(call) as { readonly patch: { readonly nodes: Record<string, Record<string, unknown>> } };
  const change = copy.patch.nodes[id];
  assert.ok(change !== undefined, JSON.stringify(copy));
  const wait = def["wait"] as Readonly<Record<string, unknown>> | undefined;
  const keys = def["keys"] as Readonly<Record<string, unknown>> | undefined;
  change[field] = field === "goal" ? "Do it again."
    : field === "argv" ? ["/usr/bin/true"]
    : field === "wait" ? { ...(wait ?? {}), until_argv: ["/usr/bin/true"] }
    : Object.fromEntries(Object.keys(keys ?? {}).map((key) => [key, `${okId}.ok`]));
  return copy.patch;
}

test("a failed step's amend call names a field of its kind, and the door takes it with a real value", async (t) => {
  const cases = build();
  const seats: Record<string, object> = { "*": { says: {} } };
  for (const one of cases) {
    for (const { kind, def } of one.nodes.values()) {
      if (kind === "agent") seats[`${String(def["id"])}#0`] = { says: {}, refused: "HTTP 400: no" };
    }
  }
  const at = box(seats, { harnesses: { talker: { module: join(import.meta.dirname, "support/talker-adapter.ts") } } });
  const own = join(at.home, "own");
  mkdirSync(own);
  writeFileSync(join(own, "chat-me"), "idle");
  const env = { ...at.env, TALKER_HOME: own, TALKER_SESSION: "me" };
  const mcp = await client(t, env, () => ({ action: "accept", content: { allow: true } }));
  t.after(() => mcp.close());

  const pool: string[] = [];
  const take = (reply: unknown): unknown => {
    const news = typeof reply === "object" && reply !== null && "news" in reply ? (reply as { readonly news?: unknown }).news : undefined;
    if (typeof news === "string" && news !== "") pool.push(news);
    return reply;
  };
  const heard = (): readonly string[] => existsSync(join(own, "heard"))
    ? readFileSync(join(own, "heard"), "utf8").trim().split("\n").filter((line) => line !== "").map((line) => String((JSON.parse(line) as { readonly text?: unknown }).text ?? ""))
    : [];

  // All runs go at once: a run that waits on its driver to come up would otherwise cost that wait once more for each case.
  const runs = await Promise.all(cases.map(async (one) => {
    const got = take(await mcp.weef({ action: "run", graph: one.graph })) as { readonly reply?: { readonly run?: unknown }; readonly run?: unknown };
    return String(got.reply?.run ?? got.run);
  }));

  // Blocks of news, by the run each belongs to: a notice is one paragraph after the header that names its run.
  const blocks = new Map<string, Set<string>>();
  const ingest = (): void => {
    for (const text of [...pool, ...heard()]) {
      let run: string | undefined;
      for (const raw of text.split(/\n\n+/u)) {
        const block = raw.trim();
        if (block === "") continue;
        const header = /^\[weef\] News of run .* \(([^)]+)\)/u.exec(block);
        if (header !== null) { run = header[1]; continue; }
        if (run === undefined) continue;
        const mine = blocks.get(run) ?? new Set<string>();
        mine.add(block);
        blocks.set(run, mine);
      }
    }
  };
  const blockStarting = (run: string, prefix: string): string | undefined => [...(blocks.get(run) ?? [])].find((block) => block.startsWith(prefix));
  const allTold = (): boolean => {
    ingest();
    return cases.every((one, at) => {
      const run = runs[at] ?? "";
      return one.failed.every((id) => blockStarting(run, `Step ${id} failed`) !== undefined)
        && one.asking.every((id) => blockStarting(run, `Gate ${id} asks`) !== undefined);
    });
  };
  await until(async () => {
    if (allTold()) return true;
    take(await mcp.weef({ action: "list" }));
    return false;
  }, (ready) => ready);

  const seenFields = new Set<string>();
  const seenKinds = new Set<string>();
  const takes: { readonly run: string; readonly id: string; readonly patch: Record<string, unknown> }[] = [];
  for (const [at, one] of cases.entries()) {
    const run = runs[at] ?? "";
    ingest();
    const mine = [...(blocks.get(run) ?? [])];
    const failedBlocks = mine.filter((block) => /^Step \S+ failed/u.test(block));
    const gotFailed = new Set(failedBlocks.map((block) => /^Step (\S+) failed/u.exec(block)?.[1] ?? ""));
    assert.deepEqual(gotFailed, new Set(one.failed), `the failed steps of run ${run}`);
    for (const id of one.asking) {
      const block = blockStarting(run, `Gate ${id} asks`);
      assert.ok(block !== undefined, `the question of ${id} in run ${run}`);
      assert.equal(amendOf(block), undefined, `a gate that asks a person gets no amend call: ${block}`);
      seenKinds.add("gate-ask");
    }
    for (const block of failedBlocks) {
      const id = /^Step (\S+) failed/u.exec(block)?.[1] ?? "";
      const node = one.nodes.get(id);
      assert.ok(node !== undefined, `a failed step that the graph has: ${id}`);
      seenKinds.add(node.kind);
      const field = fieldOf(node.def);
      const amend = amendOf(block);
      if (field === undefined) {
        assert.equal(amend, undefined, `a ${node.kind} step gets no amend call: ${block}`);
        continue;
      }
      assert.ok(amend !== undefined, `a ${node.kind} step gets an amend call: ${block}`);
      const call = amend.call;
      assert.equal(call.action, "amend", amend.line);
      assert.equal(call.run, run, amend.line);
      assert.deepEqual(Object.keys(call.patch ?? {}), ["nodes"], amend.line);
      const changes = call.patch?.nodes ?? {};
      assert.deepEqual(Object.keys(changes), [id], amend.line);
      const change = changes[id] ?? {};
      const names = Object.keys(change);
      assert.deepEqual(names, [field.name], `the call names the field a ${node.kind} step has: ${amend.line}`);
      for (const key of names) assert.ok(Object.hasOwn(node.def, key), `a field the step lacks is never named: ${amend.line}`);
      if (field.edit) {
        assert.deepEqual(change[field.name], node.def[field.name], `the call shows ${field.name} as it is: ${amend.line}`);
        assert.equal(amend.named, field.name, amend.line);
        assert.equal(amend.edit, field.name, amend.line);
        assert.match(amend.line, new RegExp(`edit ${field.name} in the call before sending`, "u"));
      } else {
        assert.equal(amend.named, undefined, amend.line);
        assert.equal(amend.edit, undefined, amend.line);
      }
      takes.push({ run, id, patch: filledPatch(call, id, field.name, node.def, one.okId) });
      seenFields.add(field.name);
    }
  }

  // Each filled call goes back through the amend door on its own, dry: taken, it names the step to run again.
  const done = await Promise.all(takes.map(async (one) => ({ ...one, got: take(await mcp.weef({ action: "amend", run: one.run, patch: one.patch, dry_run: true })) })));
  for (const { run, id, got } of done) {
    const would = got as { readonly again?: unknown; readonly reply?: { readonly again?: unknown } };
    const again = would.again ?? would.reply?.again;
    assert.ok(Array.isArray(again) && again.includes(id), `the filled call for ${id} of ${run} is accepted and starts it again: ${JSON.stringify(got)}`);
  }
  await Promise.all(cases.flatMap((one, at) => one.asking.length === 0 ? [] : [mcp.weef({ action: "stop", run: runs[at] ?? "" }).then(take)]));

  assert.deepEqual([...seenFields].sort(), ["argv", "goal", "keys", "wait"]);
  for (const kind of ["agent", "exec", "gate-wait", "gate-ask", "echo-publish", "join"]) assert.ok(seenKinds.has(kind), `a ${kind} step failed or asked in some case`);
  for (const run of runs) await until(() => driversOf(run), (pids) => pids.length === 0);
});
