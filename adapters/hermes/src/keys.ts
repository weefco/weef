// What only Hermes can serve of a graph, beside the flags of `hermes chat`: `profile`, `repo` (its work in that repository is
// committed when it says that it is done), `bead_close` (the tracker item it names is closed by then) and `read_only`.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { Adapter, Agent, Judging, Objection } from "@weefco/weef";
import { rootOf } from "./homes.ts";
import { asked } from "./models.ts";

type Graph = Parameters<NonNullable<Adapter["judge"]>>[0];
type Unkept = ReturnType<NonNullable<Adapter["unkept"]>>;
type Bead = { readonly store: string; readonly id: string };
const stepsIn = <T>(graph: Graph): readonly (T & { readonly id: string })[] => graph["nodes"] as unknown as readonly (T & { readonly id: string })[];

/** The profiles that take work from this home. A profile says so itself: its `workflow_team.json` lists this one's name
 *  under `accept_from`, and a home that is no profile is called `default` there. */
export function willing(home: string): readonly string[] {
  const all = join(rootOf(home), "profiles");
  const own = home === rootOf(home) ? "default" : basename(home);
  if (!existsSync(all)) return [];
  return readdirSync(all).filter((name) => {
    if (!existsSync(join(all, name, "config.yaml"))) return false;
    try {
      const { accept_from: from } = JSON.parse(readFileSync(join(all, name, "workflow_team.json"), "utf8")) as { readonly accept_from?: unknown };
      return Array.isArray(from) && from.includes(own);
    } catch {
      return false;
    }
  });
}

/** How long git or bd may take. A run stands still meanwhile. */
const LIMIT_MS = 10_000;

/** What tracked files a repository has that differ from its last commit, as a sentence, or nothing. New files do not count,
 *  they may be scratch, and a folder that git cannot judge has nothing to say. */
function uncommitted(repo: string, runDir: string): string | undefined {
  const path = repo === "~" || repo.startsWith("~/") ? join(homedir(), repo.slice(1)) : resolve(runDir, repo);
  const { status, stdout } = spawnSync("git", ["-C", path, "status", "--porcelain", "--untracked-files=no"], { encoding: "utf8", timeout: LIMIT_MS });
  const changes = status === 0 ? stdout.split("\n").filter((line) => line !== "") : [];
  const some = changes.slice(0, 5).map((line) => line.trim()).join(", ");
  return changes.length === 0 ? undefined : `${path} has ${String(changes.length)} uncommitted ${changes.length === 1 ? "change" : "changes"} (${some}${changes.length > 5 ? ", …" : ""})`;
}

/** The steps that would have to fail for what others left in their repository. None may be at work in there now. */
export const dirty = (graph: Graph, { runDir, starts }: Pick<Judging, "runDir" | "starts">): readonly Objection[] => stepsIn<{ readonly repo?: string }>(graph).flatMap(({ id, repo }) => {
  const left = repo === undefined || !starts(id) ? undefined : uncommitted(repo, runDir);
  return left === undefined ? [] : [{ step: id, why: `it is to work in a repository that is not clean: ${left}. Commit or stash that first` }];
});

const READS_ONLY = "You may only read and search, with tools such as read_file, search_files and web_search. Every other tool is refused to you, the terminal too, also for a command that only reads. Report what you find.";
const closes = ({ store, id }: Bead): string =>
  `When the work is done, close the bead ${id}: \`bd -C ${store} close ${id} --actor <its assignee>\`, and read it back with \`bd -C ${store} show ${id} --json\`. `
  + "weef reads it too, and this step fails when the bead is still open. If you may not close it, say `close-pending: <why>` in your answer and claim nothing.";

export const rules = ({ readOnly }: Agent, step: Readonly<Record<string, unknown>>): readonly string[] =>
  [...(readOnly === true ? [READS_ONLY] : []), ...(step["bead_close"] === undefined ? [] : [closes(step["bead_close"] as Bead)])];

/** The steps that may only read and that nothing would keep to that. The plugin that the Hermes of this home, or of one of
 *  its profiles, has loaded says that it keeps a `read_only` step to reads: it answers `weef-plugin`, the one command
 *  that it registers, with `fences: true` and a clean exit. A plugin of any name that is not loaded there has no such
 *  command, one whose command fails has not answered, and one that does not fence says no. */
export function unfenced(graph: Graph, home: string): readonly Objection[] {
  const steps = stepsIn<{ readonly read_only?: boolean; readonly profile?: string }>(graph).filter(({ read_only: only }) => only === true);
  const fenced = new Map([...new Set(steps.map(({ profile }) => profile))].map((profile) => {
    const said = asked(["weef-plugin"], home, profile) as { readonly fences?: unknown } | undefined;
    return [profile, said?.fences === true];
  }));
  return steps.filter(({ profile }) => fenced.get(profile) !== true)
    .map(({ id, profile }) => ({ step: id, why: `it may only read, and no plugin of ${profile === undefined ? "this Hermes" : `the profile '${profile}'`} says that it keeps it to that: the one that does answers \`hermes weef-plugin\` with \`fences: true\`` }));
}

/** Why the item does not count as closed, by what `bd` says of it now, or nothing. */
function open({ store, id }: Bead): string | undefined {
  const { status, stdout, error } = spawnSync("bd", ["-C", store, "show", id, "--json"], { encoding: "utf8", timeout: LIMIT_MS });
  if (error !== undefined) return `bd could not say: ${error.message}`;
  if (status !== 0) return `bd found no such bead in ${store} (exit ${String(status)})`;
  try {
    const said = JSON.parse(stdout) as unknown;
    const bead = (Array.isArray(said) ? said : [said]).find((one) => (one as { readonly id?: unknown } | null)?.id === id) as { readonly status?: unknown; readonly assignee?: unknown } | undefined;
    return bead?.status === "closed" ? undefined : `it is ${String(bead?.status ?? "not there")}, assigned to ${String(bead?.assignee ?? "nobody")}`;
  } catch {
    return "bd said something that is no JSON";
  }
}

export const unkeptIn = (runDir: string): Unkept => (promise) => {
  if ("bead" in promise) return open(promise.bead);
  const left = uncommitted(promise.repo, runDir);
  return left === undefined ? undefined : `${left}: the steps after this one would not see that work. Commit it there and retry the step`;
};
