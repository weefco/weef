import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";

export const homeOr = (home: string | undefined): string => home ?? join(homedir(), ".hermes");
export const rootOf = (home: string): string => basename(dirname(home)) === "profiles" ? dirname(dirname(home)) : home;
export const homeOf = (home: string, profile: string | undefined): string => profile === undefined ? home : join(rootOf(home), "profiles", profile);

export function nameOf(home: string, known: string): string {
  if (rootOf(home) === rootOf(known)) return home === rootOf(home) ? "default" : basename(home);
  return home.startsWith(homedir() + sep) ? `~${home.slice(homedir().length)}` : home;
}

export const hermesBin = (): string => process.env["WEEF_HERMES_BIN"] || "hermes";
