// Loaded with `--import` into one `weef inbox`: it stops as it is about to take the mark of its session, leaves the file WEEF_HELD to
// say so, and goes on once somebody has removed that.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const held = process.env.WEEF_HELD;
const { existsSync, renameSync, writeFileSync } = fs;
fs.renameSync = (from, to) => {
  if (to.endsWith(".telling")) {
    writeFileSync(held, "");
    while (existsSync(held)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  renameSync(from, to);
};
syncBuiltinESMExports();
