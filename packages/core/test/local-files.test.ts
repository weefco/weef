import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import { localFiles } from "../src/local-files.ts";

const BASE = mkdtempSync(join(tmpdir(), "weef-local-files-"));
const OUTSIDE = join(BASE, "outside");
mkdirSync(OUTSIDE, { recursive: true });
writeFileSync(join(OUTSIDE, "hostname"), "weef-host\n", "utf8");
after(() => { rmSync(BASE, { recursive: true, force: true }); });

function tree(name: string): string {
  const runDir = join(BASE, name, "run");
  mkdirSync(join(runDir, "work", "n1"), { recursive: true });
  return runDir;
}

test("a regular file under the run dir reads, and the bytes are exactly the file's", () => {
  const runDir = tree("regular");
  writeFileSync(join(runDir, "work", "n1", "out.txt"), "landed\n", "utf8");
  const bytes = localFiles(runDir).read("work/n1/out.txt");
  assert.equal(bytes?.toString("utf8"), "landed\n");
  assert.equal(bytes?.byteLength, 7);
});

test("fill writes a record file whose text changed, and does not write again one whose text stands", async () => {
  const runDir = join(BASE, "fill", "run");
  const files = localFiles(runDir);
  const one = { path: "nodes/n1.json", text: "{\n  \"status\": \"done\"\n}\n" };
  files.fill({ files: [one], prompts: [] });
  const target = join(runDir, "nodes", "n1.json");
  const first = statSync(target).mtimeMs;
  await new Promise((resolve) => setTimeout(resolve, 20));
  files.fill({ files: [one], prompts: [] });
  assert.equal(statSync(target).mtimeMs, first, "the same bytes are not written again");
  const changed = { path: one.path, text: "{\n  \"status\": \"failed\"\n}\n" };
  files.fill({ files: [changed], prompts: [] });
  assert.equal(readFileSync(target, "utf8"), changed.text, "a file whose text changed is written whole");
});

test("a link inside the run dir, and a run dir reached through a link, still read", () => {
  const real = join(BASE, "linked", "real");
  mkdirSync(join(real, "work", "n1"), { recursive: true });
  writeFileSync(join(real, "work", "n1", "real.txt"), "real bytes\n", "utf8");
  symlinkSync(join(real, "work", "n1", "real.txt"), join(real, "work", "n1", "link.txt"));
  const alias = join(BASE, "linked", "alias");
  symlinkSync(real, alias);
  assert.equal(localFiles(alias).read("work/n1/link.txt")?.toString("utf8"), "real bytes\n");
});

test("a link out of the run dir reads nothing, and the outside bytes are nowhere", () => {
  const runDir = tree("escape");
  symlinkSync(OUTSIDE, join(runDir, "work", "n1", "peek"));
  const bytes = localFiles(runDir).read("work/n1/peek/hostname");
  assert.equal(bytes, undefined);
});

test("`..`, an absolute path, an absent file, a directory and an absent run dir all read as missing", () => {
  const runDir = tree("absent");
  writeFileSync(join(runDir, "..", "escape.txt"), "outside\n", "utf8");
  writeFileSync(join(runDir, "work", "n1", "here.txt"), "here\n", "utf8");
  const files = localFiles(runDir);
  assert.equal(files.read("work/../../escape.txt"), undefined, "`..` past the run dir");
  assert.equal(files.read("/etc/hostname"), undefined, "an absolute path");
  assert.equal(files.read("work/n1/nope.txt"), undefined, "an absent file");
  assert.equal(files.read("."), undefined, "a directory");
  assert.equal(localFiles(join(BASE, "no-run-dir", "run")).read("work/n1/out.txt"), undefined,
    "a run dir that is not there");
});

const CHILD = join(BASE, "child.ts");
writeFileSync(CHILD, `
import { Worker } from "node:worker_threads";
new Worker('setInterval(() => { if (process.memoryUsage().rss > 96 * 1024 * 1024) process.kill(process.pid, "SIGKILL"); }, 20);', { eval: true }).unref();
import { localFiles } from ${JSON.stringify(fileURLToPath(new URL("../src/local-files.ts", import.meta.url)))};
const bytes = localFiles(process.argv[2] as string).read(process.argv[3] as string);
process.stdout.write(bytes === undefined ? "REFUSED" : "READ " + String(bytes.byteLength));
`);

/** The door in a child that can be killed: a read that never returns is a death, not a hung test, and the child kills itself past 96 MB. */
function readInChild(runDir: string, path: string): string {
  const env = { ...process.env } as Record<string, string>;
  delete env["NODE_TEST_CONTEXT"];
  const ran = spawnSync(process.execPath, [CHILD, runDir, path],
    { encoding: "utf8", timeout: 30_000, maxBuffer: 1 << 20, env });
  return ran.error === undefined ? ran.stdout : `CHILD DIED: ${ran.error.message}`;
}

test("the child reads a plain file", () => {
  const runDir = tree("child");
  writeFileSync(join(runDir, "work", "n1", "out.txt"), "landed\n", "utf8");
  assert.equal(readInChild(runDir, "work/n1/out.txt"), "READ 7");
});

test("a link to an endless device reads as missing at once", () => {
  const runDir = tree("devzero");
  symlinkSync("/dev/zero", join(runDir, "work", "n1", "zero"));
  assert.equal(readInChild(runDir, "work/n1/zero"), "REFUSED");
});

test("a pipe inside the run dir reads as missing at once instead of blocking", () => {
  const runDir = tree("fifo");
  const made = spawnSync("mkfifo", [join(runDir, "work", "n1", "pipe")], { encoding: "utf8" });
  assert.equal(made.status, 0, `mkfifo ran: ${made.stderr}`);
  assert.equal(readInChild(runDir, "work/n1/pipe"), "REFUSED");
});
