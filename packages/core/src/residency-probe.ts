import { accessSync, constants, realpathSync, statSync } from "node:fs";
import type { Residency } from "./grammar/env.ts";

function answered<T>(read: () => T, otherwise: T): T {
  try {
    return read();
  } catch {
    return otherwise;
  }
}
const isFile = (path: string): boolean => answered(() => statSync(path).isFile(), false);

export const hostResidency: Residency = {
  isResidentFile: isFile,
  isProgram: (path) => isFile(path) && answered(() => { accessSync(path, constants.X_OK); return true; }, false),
  realpath: (path) => answered(() => realpathSync(path), path),
  isLinkedWorktree: (dir) => isFile(`${dir}/.git`),
};
