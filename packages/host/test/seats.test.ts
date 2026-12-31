import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { seatOf } from "../src/seats.ts";
import { bareEnv } from "./support/env.ts";

const CHILD = join(import.meta.dirname, "support", "seat-child.ts");

type Line = { readonly at: number; readonly event: string; readonly key: string; readonly dir: string };
type Child = { readonly killer: () => void; readonly over: Promise<number | null> };

/** A WEEF_HOME of its own, and the children that work in one pool under it. */
function poolOf() {
  const home = mkdtempSync(join(tmpdir(), "weef-seats-"));
  const journal = join(home, "journal.jsonl");
  mkdirSync(join(home, "runs"), { recursive: true });
  writeFileSync(journal, "");
  const lines = (): readonly Line[] => readFileSync(journal, "utf8").split("\n").filter((one) => one !== "").map((one) => JSON.parse(one) as Line);
  const started = (key: string): readonly Line[] => lines().filter((one) => one.key === key && one.event === "start");
  const until = async (what: string, is: () => boolean, limitMs = 15_000): Promise<void> => {
    const deadline = Date.now() + limitMs;
    while (!is()) {
      assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  /** Starts a driver of the run `name` that asks for seats for `keys`. */
  const drive = (name: string, keys: readonly string[], spec: { readonly cap: number; readonly paceMs?: number; readonly lender?: string; readonly workMs?: number }): Child => {
    const dir = join(home, "runs", name);
    mkdirSync(join(dir, "rounds"), { recursive: true });
    const rounds = keys.map((key) => join(dir, "rounds", `${encodeURIComponent(`${key}#0/1`)}`));
    for (const round of rounds) mkdirSync(round, { recursive: true });
    const body = JSON.stringify({ keys, cap: spec.cap, paceMs: spec.paceMs ?? 0, ...(spec.lender === undefined ? {} : { lender: spec.lender }), workMs: spec.workMs ?? 200, journal });
    const child = spawn(process.execPath, [CHILD, dir, body, ...rounds], {
      env: { ...bareEnv(), WEEF_HOME: home }, stdio: ["ignore", "ignore", "inherit"],
    });
    const over = new Promise<number | null>((resolve) => { child.on("exit", (code) => { resolve(code); }); });
    return { killer: () => { writeFileSync(journal, `${JSON.stringify({ at: Date.now(), event: "killed", key: "", dir })}\n`, { flag: "a" }); child.kill("SIGKILL"); }, over };
  };
  /** The most agents that held a seat at once. */
  const mostAtOnce = (): number => {
    const all = lines();
    let most = 0;
    // A seat whose child was killed is given up at the kill, as the pool gives it up once the process is gone.
    const spans = all.filter((one) => one.event === "start").map((start) => {
      const ended = all.find((end) => end.event === "end" && end.key === start.key && end.dir === start.dir && end.at >= start.at)?.at;
      const killed = all.find((end) => end.event === "killed" && end.dir === start.dir && end.at >= start.at)?.at;
      return { from: start.at, to: ended ?? killed ?? Infinity };
    });
    for (const { from } of spans) {
      const at = spans.filter((span) => span.from <= from && from < span.to).length;
      most = Math.max(most, at);
    }
    return most;
  };
  return { home, lines, started, until, drive, mostAtOnce };
}

test("never more agents than the cap, however many drivers ask at once", async () => {
  const at = poolOf();
  const names = ["r1", "r2", "r3", "r4", "r5"];
  const children = names.map((name) => at.drive(name, ["1", "2", "3", "4"].map((key) => `${name}-${key}`), { cap: 3, workMs: 60 }));
  assert.deepEqual(await Promise.all(children.map(({ over }) => over)), names.map(() => 0));
  assert.equal(at.lines().filter(({ event, key }) => event === "start" && key !== "").length, 20);
  assert.equal(at.mostAtOnce(), 3, "the seats were never all in use, or there were more than three");
});

test("the seats are served first come first served", async () => {
  const at = poolOf();
  // One agent at a time, and each keeps its seat for a while.
  const first = at.drive("first", ["a"], { cap: 1, workMs: 400 });
  await at.until("a to start", () => at.started("a").length === 1);
  const second = at.drive("second", ["b"], { cap: 1, workMs: 200 });
  await at.until("b to have its place in the line", () => at.lines().some(({ event, key }) => event === "asked" && key === "b"));
  const third = at.drive("third", ["c"], { cap: 1, workMs: 200 });
  assert.deepEqual(await Promise.all([first.over, second.over, third.over]), [0, 0, 0]);
  const order = at.lines().filter(({ event }) => event === "start").map(({ key }) => key);
  assert.deepEqual(order, ["a", "b", "c"]);
  assert.equal(at.mostAtOnce(), 1);
});

test("a killed holder's seat comes free", async () => {
  const at = poolOf();
  const holder = at.drive("holder", ["a"], { cap: 1, workMs: 60_000 });
  await at.until("a to start", () => at.started("a").length === 1);
  const waiter = at.drive("waiter", ["b"], { cap: 1, workMs: 100 });
  await at.until("b to have its place in the line", () => at.lines().some(({ event, key }) => event === "asked" && key === "b"));
  // The waiter's loop looks for a seat every 10 ms; a few rounds of it leave the held seat held.
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(at.started("b").length, 0, "a seat was free while its holder worked");
  holder.killer();
  await at.until("b to start", () => at.started("b").length === 1);
  assert.equal(await waiter.over, 0);
  assert.equal(at.mostAtOnce(), 1);
});

test("a borrower does not wait for its lender", async () => {
  const at = poolOf();
  // The lender holds the only seat and works the whole while.
  const lender = at.drive("lender", ["l"], { cap: 1, workMs: 60_000 });
  await at.until("l to start", () => at.started("l").length === 1);
  const lenderDir = join(at.home, "runs", "lender");
  const borrower = at.drive("borrower", ["b"], { cap: 1, workMs: 100, lender: seatOf(lenderDir, "l") });
  assert.equal(await borrower.over, 0);
  assert.equal(at.started("b").length, 1);
  // A lent seat counts once: the lender's own agent and the borrower's are one seat, and a third does not get in.
  const other = at.drive("other", ["c"], { cap: 1, workMs: 100 });
  await at.until("c to have its place in the line", () => at.lines().some(({ event, key }) => event === "asked" && key === "c"));
  // The other's loop looks for a seat every 10 ms; a few rounds of it leave the lent seat lent.
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(at.started("c").length, 0, "a second seat was free while the one was lent");
  lender.killer();
  await at.until("c to start", () => at.started("c").length === 1);
  assert.equal(await other.over, 0);
});

test("seatOf names a seat by the run's folder and the key of its prompt", () => {
  assert.equal(seatOf("/run", "a#0"), "/run a#0");
  assert.ok(existsSync(CHILD));
});
