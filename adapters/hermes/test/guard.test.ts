// A `read_only` step is fenced by what the loaded plugin answers to `hermes weef-plugin`, not by a name in the Hermes
// config: the step is refused exactly when the answer of its own Hermes home or profile is not `fences: true` with a clean
// exit, whatever the plugin is called and whatever the config enables.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { type Rng, rng } from "../../../packages/core/test/support/gen.ts";
import hermes from "../src/index.ts";
import { agent } from "./home.ts";
import { asked, scratch } from "./support.ts";

type Graph = Parameters<NonNullable<typeof hermes.judge>>[0];
type Objection = { readonly step: string; readonly why: string };

/** What the plugin of one home or profile says to the fence question. `no-command` is a home where the plugin is not
 *  loaded, and `providers-only` a command that answers for providers but says nothing of a fence. */
type Answer = "fences-true" | "fences-false" | "no-command" | "providers-only";
const ANSWERS: readonly Answer[] = ["fences-true", "fences-false", "no-command", "providers-only"];
const EXITS: readonly (number | undefined)[] = [undefined, undefined, undefined, 0, 1, 2];
const NAMES = ["weef", "hermes-workflows", "fence-guard", "plugin-7", "WEEF"];
const PROFILES = ["writer", "reader", "reviewer", "profile-3", "profile-19"];

type Case = {
  readonly enabled: readonly string[];
  readonly entries: Readonly<Record<string, { readonly enabled: boolean }>>;
  readonly profiles: readonly (string | undefined)[];
  readonly answers: readonly Answer[];
  readonly exit: number | undefined;
  readonly unreadable: boolean;
  readonly dying: boolean;
};

function genCase(r: Rng): Case {
  const profiles: (string | undefined)[] = [r.chance(0.35) ? undefined : r.pick(PROFILES)];
  if (r.chance(0.5)) {
    const other = r.chance(0.35) ? undefined : r.pick(PROFILES);
    if (!profiles.includes(other)) profiles.push(other);
  }
  const answers = profiles.map(() => r.pick(ANSWERS));
  const enabled = r.chance(0.25) ? [] : [...new Set([r.pick(NAMES), ...(r.chance(0.4) ? [r.pick(NAMES)] : [])])];
  const entries = r.chance(0.25) ? { [r.pick(NAMES)]: { enabled: r.chance(0.5) } } : {};
  return { enabled, entries, profiles, answers, exit: r.pick(EXITS), unreadable: r.chance(0.12), dying: r.chance(0.1) };
}

/** The script of the stand-in `hermes`: its config wears the plugin names, and the fence answer is what the command says. */
const scriptOf = (c: Case): Record<string, unknown> => {
  const fences: Record<string, boolean> = {};
  const providers: Record<string, readonly string[]> = {};
  c.profiles.forEach((profile, at) => {
    const key = profile ?? "";
    const answer = c.answers[at];
    if (answer === "fences-true") fences[key] = true;
    else if (answer === "fences-false") fences[key] = false;
    else if (answer === "providers-only") providers[key] = [];
  });
  return {
    agents: { "*": { answer: { ok: true } } },
    config: { plugins: { enabled: c.enabled, ...(Object.keys(c.entries).length === 0 ? {} : { entries: c.entries }) } },
    fences,
    providers,
    ...(c.exit === undefined ? {} : { commandExit: c.exit }),
    unreadable: c.unreadable,
  };
};

/** Whether the step of that profile is kept to reading by what the plugin answered. A command that printed its answer
 *  and then died as a timeout does, or exited with anything but zero, has answered nothing. */
const fencedAt = (c: Case, at: number): boolean =>
  !c.dying && !c.unreadable && (c.exit === undefined || c.exit === 0) && c.answers[at] === "fences-true";

test("a read_only step is started exactly when the loaded plugin answers fences true, whatever its name", () => {
  const agents = { "*": { answer: { ok: true } } };
  const { dir, script, env } = scratch(agents);
  // A command that prints `fences: true` and is then killed before a clean exit, as a timeout kills one.
  const dying = join(dir, "hermes-dies");
  writeFileSync(dying, "#!/bin/sh\nprintf '{\"fences\":true}\\n'\nkill -9 $$\n", { mode: 0o755 });
  const before = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  let started = 0;
  let refused = 0;
  let unnamedYes = 0;
  let namedNo = 0;
  try {
    for (let seed = 1; seed <= 40; seed += 1) {
      const c = genCase(rng(seed));
      const label = `seed ${String(seed)}: ${JSON.stringify(c)}`;
      writeFileSync(script, JSON.stringify(scriptOf(c)));
      const nodes = c.profiles.map((profile, at) => agent(`read${String(at)}`, { read_only: true, ...(profile === undefined ? {} : { profile }) }));
      const home = c.profiles[0];
      nodes.push(agent("write0", home === undefined ? { read_only: false } : { read_only: false, profile: home }));
      const graph = { name: "guard", nodes } as unknown as Graph;
      const current = process.env["WEEF_HERMES_BIN"];
      if (c.dying) process.env["WEEF_HERMES_BIN"] = dying;
      const from = asked(script).length;
      let objections: readonly Objection[];
      try {
        objections = hermes.judge?.(graph, { home: dir, runDir: dir, starts: () => false, isQuiet: false }) as readonly Objection[] ?? [];
      } finally {
        if (c.dying) {
          if (current === undefined) delete process.env["WEEF_HERMES_BIN"];
          else process.env["WEEF_HERMES_BIN"] = current;
        }
      }
      const expected = c.profiles.flatMap((_profile, at) => (fencedAt(c, at) ? [] : [`read${String(at)}`]));
      assert.deepEqual(objections.map(({ step }) => step), expected, label);
      for (const { step, why } of objections) {
        const at = Number(step.slice(4));
        const profile = c.profiles[at];
        const where = profile === undefined ? "this Hermes" : `the profile '${profile}'`;
        assert.ok(why.startsWith(`it may only read, and no plugin of ${where} says that it keeps it to that:`), `${label}: ${why}`);
        assert.ok(why.includes("hermes weef-plugin"), `${label}: the reason does not name the command that gave no answer: ${why}`);
        assert.ok(why.includes("fences: true"), `${label}: the reason does not say what the plugin answers: ${why}`);
      }
      if (!c.dying) {
        const calls = asked(script).slice(from);
        assert.equal(calls.filter((argv) => argv.includes("config")).length, 0, `${label}: the adapter read a plugin name from the config`);
        const fenceCalls = calls.filter((argv) => argv.includes("weef-plugin"));
        assert.deepEqual(calls.length, fenceCalls.length, `${label}: the adapter asked Hermes something else`);
        assert.deepEqual(fenceCalls, c.profiles.map((p) => (p === undefined ? ["weef-plugin"] : ["-p", p, "weef-plugin"])), `${label}: the fence was not asked once of each profile`);
      }
      if (expected.length === 0) started += 1;
      else refused += 1;
      if (c.profiles.some((_p, at) => fencedAt(c, at)) && !c.enabled.includes("weef")) unnamedYes += 1;
      if (!c.unreadable && c.answers.some((answer, at) => answer === "fences-false" && !fencedAt(c, at) && c.enabled.includes("weef"))) namedNo += 1;
    }
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.ok(started > 0, "no generated case started a read_only step");
  assert.ok(refused > 0, "no generated case refused a read_only step");
  assert.ok(unnamedYes > 0, "no generated case let a step start under a plugin the config does not name weef");
  assert.ok(namedNo > 0, "no generated case refused a step although the config names weef");
});
