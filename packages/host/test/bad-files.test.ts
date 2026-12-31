// A regular file stands where a folder belongs, and a folder where a file belongs: wrong for every user, root too.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { agent, box, driversOf, until, type Said } from "./support/box.ts";

const stack = (stderr: string): boolean => /^\s+at .+:\d+:\d+\)?$/mu.test(stderr) || /\bnode:(fs|internal)\b|Duration\.js|EACCES|EISDIR/u.test(stderr);
const structured = (code: number | null, stderr: string, out: unknown): boolean => code === 2 && (out !== undefined && "refused" in (out as object) || stderr.startsWith("weef: "));
const bad = ({ code, stderr, out }: Said) => structured(code, stderr, out) && !stack(stderr) ? [] : [[code, stderr.split("\n")[0]]];

test("a fault of the home or of a file is refused in the command's words, and never a raw stack trace", async () => {
  const at = box({ "a#0": { says: { ok: true }, calls: 3, paceMs: 50, holds: true }, "*": { says: { ok: true } } }, { seats: 1 });
  const run = await at.start([agent("a"), agent("b")]);
  await until(at.calls, (all) => all.length === 1);

  const folder = join(at.home, "adir");
  mkdirSync(folder);
  const dirShown = await Promise.all([at.weef("validate", folder), at.weef("save", "foo", folder), at.weef("run", folder)]);
  const dirBad = dirShown.flatMap(bad);

  const tiny = await at.weef("wait", run, "--timeout", "1e-9");
  const tinyOk = (tiny.code === 0 && tiny.out !== undefined) || structured(tiny.code, tiny.stderr, tiny.out);
  const tinyBad = tinyOk && !stack(tiny.stderr) ? [] : [[tiny.code, tiny.stderr.split("\n")[0]]];

  const unwritable = box({ "*": { says: { ok: true } } });
  const file = unwritable.graph([agent("a")]);
  writeFileSync(join(unwritable.home, "runs"), "");
  writeFileSync(join(unwritable.home, "library"), "");
  const homeShown: Said[] = await Promise.all([
    unwritable.weef("run", file),
    unwritable.weef("save", "foo", file),
  ]);
  const noConfig = box({ "*": { says: { ok: true } } });
  unlinkSync(join(noConfig.home, "config.json"));
  mkdirSync(join(noConfig.home, "config.json"));
  homeShown.push(await noConfig.weef("harnesses", "--add", join(import.meta.dirname, "support/standin-adapter.ts")));
  const homeBad = homeShown.flatMap(bad);

  const config = join(at.home, "config.json");
  renameSync(config, join(at.home, "config.moved"));
  mkdirSync(config);
  let statusShown: Said;
  let drivers = -1;
  try {
    statusShown = await at.weef("status", run);
    // The driver is looked at for a while, and must still be there at each look: one that status ended would be gone.
    for (let looks = 0; looks < 25 && drivers !== 0; looks += 1) {
      drivers = driversOf(run).length;
      await new Promise((done) => setTimeout(done, 100));
    }
  } finally {
    rmdirSync(config);
    renameSync(join(at.home, "config.moved"), config);
  }
  const configBad = structured(statusShown.code, statusShown.stderr, statusShown.out) && !stack(statusShown.stderr) && drivers > 0 ? []
    : [[statusShown.code, statusShown.stderr.split("\n")[0], drivers]];
  await at.ok("stop", run);
  assert.equal((await at.weef("wait", run, "--timeout", "10")).out.status, "stopped");

  assert.deepEqual({ dir: dirBad, tiny: tinyBad, home: homeBad, config: configBad }, { dir: [], tiny: [], home: [], config: [] });
});

test("a lane start, the library and the list refuse an unreadable folder of the home in the command's words", async () => {
  const home = box({ "*": { says: { ok: true } } });
  const file = home.graph([agent("a")]);
  mkdirSync(join(home.home, "lanes.lock.sqlite"));
  const laneShown: Said[] = [await home.weef("run", file, "--lane-key", "k1")];
  const home2 = box({ "*": { says: { ok: true } } });
  const file2 = home2.graph([agent("a")]);
  mkdirSync(join(home2.home, "lanes.sqlite"));
  laneShown.push(await home2.weef("dispatch", file2, "--items", '["x"]'));
  const lockedBad = laneShown.flatMap(bad);

  const library = box();
  const graphFile = library.graph([agent("a")]);
  writeFileSync(join(library.home, "library"), "");
  const savedShown: readonly Said[] = [await library.weef("save", "foo", graphFile), await library.weef("library")];
  const savedBad = savedShown.flatMap(bad);

  const runs = box();
  writeFileSync(join(runs.home, "runs"), "");
  const listed = await runs.weef("list");
  const listedBad = bad(listed);

  assert.deepEqual({ locked: lockedBad, library: savedBad, list: listedBad }, { locked: [], library: [], list: [] });
});

test("an adapter named by a relative path in config.json is refused at the door or found by the driver, never left for the driver to miss", async () => {
  const at = box({ "*": { says: { ok: true } } });
  const adapter = join(import.meta.dirname, "support", "standin-adapter.ts");
  symlinkSync(adapter, join(at.home, "adapter.ts"));
  at.file("config.json", { harnesses: { standin: { module: "adapter.ts" } }, seats: 0 });
  const file = at.graph([agent("a")]);
  const run = await new Promise<{ code: number | null; stdout: string; stderr: string }>((done, reject) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, "..", "src", "cli.ts"), "run", file], { cwd: at.home, env: at.env, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => done({ code, stdout, stderr }));
  });
  const out = run.stdout === "" ? undefined : JSON.parse(run.stdout) as { readonly run?: string };
  if (run.code === 0) {
    assert.equal((await at.weef("wait", String(out?.run))).out.status, "done");
    assert.equal(at.calls().length, 1);
  } else {
    const logs = existsSync(join(at.home, "runs")) ? readdirSync(join(at.home, "runs")).filter((one) => existsSync(join(at.home, "runs", one, "driver.log"))).map((one) => readFileSync(join(at.home, "runs", one, "driver.log"), "utf8")) : [];
    const missed = logs.some((log) => /Cannot find module/u.test(log));
    assert.deepEqual([run.code, out?.run, out?.run === undefined && missed], [2, undefined, false]);
  }
});
