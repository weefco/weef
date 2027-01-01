// Loaded with `--import` into every weef process of one command: each kills itself at its own commit number WEEF_DIE_AT, on the
// way into it, or once it has landed when WEEF_DIE_AFTER is 1; with WEEF_HELD it leaves that file and waits its removal first. With
// WEEF_DIED the first of them leaves that file, and no other dies.
import { existsSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const at = Number(process.env.WEEF_DIE_AT ?? 0);
const isAfter = process.env.WEEF_DIE_AFTER === "1";
const held = process.env.WEEF_HELD;
const died = process.env.WEEF_DIED;
const real = DatabaseSync.prototype.exec;
let commits = 0;
DatabaseSync.prototype.exec = function (sql) {
  const dies = /^COMMIT/u.test(sql) && ++commits === at && !(died !== undefined && existsSync(died));
  if (dies && died !== undefined) writeFileSync(died, "");
  if (dies && held !== undefined) {
    writeFileSync(held, "");
    while (existsSync(held)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  if (dies && !isAfter) process.kill(process.pid, "SIGKILL");
  const done = real.call(this, sql);
  if (dies) process.kill(process.pid, "SIGKILL");
  return done;
};
