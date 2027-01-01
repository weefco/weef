// Which models Hermes has, by its config and by the lists it keeps of what each provider serves. No model and no provider is
// asked anything, so a check costs nothing.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Adapter, Door, Objection } from "@weefco/weef";
import { hermesBin, homeOf, rootOf } from "./homes.ts";

type Names = NonNullable<Door["models"]>;
type Graph = Parameters<NonNullable<Adapter["judge"]>>[0];
type Step = { readonly id: string; readonly type?: unknown; readonly model?: unknown; readonly provider?: unknown; readonly tier?: unknown; readonly profile?: string; readonly require_route?: unknown };

const NONE: Names = { defaultModel: null, aliases: {}, tiers: {}, providers: {}, forbiddenModels: [] };
/** Where the owner of a graph that names a tier has said which model that is. */
const TIERS = "plugins.entries.hermes-workflows.settings.models";

/** What Hermes prints as JSON to one command, in a home or in one of its profiles, and whether it exited cleanly. */
function ran(command: readonly string[], home: string, profile: string | undefined): { readonly said: unknown; readonly clean: boolean } {
  const as = profile === undefined ? [] : ["-p", profile];
  const env = { ...process.env, HERMES_HOME: profile === undefined ? home : rootOf(home) };
  const { status, stdout } = spawnSync(hermesBin(), [...as, ...command], { encoding: "utf8", timeout: 30_000, env });
  try {
    return { said: JSON.parse(stdout) as unknown, clean: status === 0 };
  } catch {
    return { said: undefined, clean: false };
  }
}

/** What Hermes prints as JSON to a command, in a home or in one of its profiles, or nothing. It takes a second or two to
 *  answer, so it is asked as little as a graph needs, and each thing once. */
const answers = new Map<string, unknown>();
function answerOf(command: readonly string[], home: string, profile: string | undefined): unknown {
  const once = [home, profile ?? "", ...command].join("\0");
  if (!answers.has(once)) answers.set(once, ran(command, home, profile).said);
  return answers.get(once);
}

/** A value of the config of a Hermes home, or of one of its profiles, or nothing. */
const configured = (key: string, home: string, profile?: string): unknown => answerOf(["config", "get", key, "--json"], home, profile);

/** What Hermes prints as JSON to one command now, or nothing. A command that did not exit cleanly has answered nothing,
 *  whatever it printed. */
export function asked(command: readonly string[], home: string, profile: string | undefined): unknown {
  const { said, clean } = ran(command, home, profile);
  return clean ? said : undefined;
}

type Fields = Readonly<Record<string, unknown>>;
const somewhere = (value: unknown, is: (object: Fields) => boolean): boolean =>
  typeof value === "object" && value !== null && ((!Array.isArray(value) && is(value as Fields)) || Object.values(value).some((inner) => somewhere(inner, is)));

/** The names a graph may give a model by, as this Hermes home resolves them. */
export function namesFor(graph: unknown, home: string): Names {
  if (!somewhere(graph, ({ model, tier }) => model !== undefined || tier !== undefined)) return NONE;
  const texts = (value: unknown): Record<string, string> => Object.fromEntries(Object.entries(value ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  const says = configured("model", home);
  const model = typeof says === "object" && says !== null ? says as Fields : {};
  const aliases = texts(model["aliases"]);
  // A tier may stand where a model does, and then it is a bare name that is no alias.
  const tiered = somewhere(graph, ({ model: name, provider, tier }) => tier !== undefined || (typeof name === "string" && provider === undefined && !name.includes("/") && !(name in aliases)));
  const banned = model["workflows_forbidden_models"];
  return {
    ...NONE, defaultModel: typeof model["default"] === "string" ? model["default"] : null, aliases, tiers: tiered ? texts(configured(TIERS, home)) : {},
    forbiddenModels: Array.isArray(banned) ? banned.filter((name) => typeof name === "string") : [],
  };
}

/** What Hermes keeps of what one provider serves. A `fallback` is a guess of its own. */
type List = { readonly at?: number; readonly fallback?: unknown; readonly models?: readonly string[] };

/** A list older than this may lack a model that the provider has by now, so it refuses none. */
const FRESH_MS = 24 * 3_600_000;

function keptIn(home: string): Readonly<Record<string, List>> {
  const file = join(home, "provider_models_cache.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Readonly<Record<string, List>> : {};
}

/** What the providers of a Hermes home serve, as far as a fresh list says. */
function listsIn(home: string, isOwn: boolean, nowMs: number): (provider: string) => readonly string[] | undefined {
  const lists = keptIn(home);
  const fresh = ({ at = 0, fallback, models = [] }: List = {}): readonly string[] | undefined => models.length === 0 || fallback === true || nowMs - at * 1000 > FRESH_MS ? undefined : models;
  const known = new Map<string, readonly string[] | undefined>();
  return (provider) => {
    if (known.has(provider)) return known.get(provider);
    let models = fresh(lists[provider]);
    // The list of a provider from the config may be filed under its address, once for each key it was asked with.
    if (models === undefined && isOwn && Object.keys(lists).some((name) => name.startsWith("custom:"))) {
      const url = configured(`providers.${provider}.base_url`, home);
      const filed = typeof url === "string" ? Object.entries(lists).filter(([name]) => name.startsWith(`custom:${url.trim().replace(/\/+$/u, "").toLowerCase()}#`)) : [];
      if (filed.length === 1) models = fresh(filed[0]?.[1]);
    }
    known.set(provider, models);
    return models;
  };
}

/** The steps of a graph, as the door of core left it, whose provider does not serve their model by the list Hermes
 *  keeps. A step that says `require_route: false` takes its chance, and what no fresh list says is no reason to refuse. */
export function missing(graph: Graph, own: string): readonly Objection[] {
  const plain = (id: string): string => id.toLowerCase().replace(/\./gu, "-");
  const homes = new Map<string, ReturnType<typeof listsIn>>();
  const serves = (home: string, provider: string): readonly string[] | undefined => {
    const lists = homes.get(home) ?? listsIn(home, home === own, Date.now());
    homes.set(home, lists);
    return lists(provider);
  };
  return (graph["nodes"] as unknown as readonly Step[]).flatMap(({ id, type, model, provider, profile, require_route: required }) => {
    if (type !== "agent" || typeof model !== "string" || typeof provider !== "string" || required === false) return [];
    const models = serves(homeOf(own, profile), provider);
    const name = model.startsWith(`${provider}/`) ? model.slice(provider.length + 1) : model;
    if (models === undefined || models.some((one) => plain(one) === plain(name))) return [];
    return [{ step: id, why: `it asks ${provider} for '${name}', and Hermes knows no such model there. It has: ${[...models].sort().join(", ")}. `
      + "`hermes model --refresh` reads the lists anew, and `require_route: false` on the step starts it as it is" }];
  });
}

/** The steps whose `provider` Hermes does not know, asked of Hermes's own command once for each profile and only for names it
 *  keeps no list of models for. A home that has no such command refuses none. */
export function unknownProviders(graph: Graph, own: string): readonly Objection[] {
  const steps = (graph["nodes"] as unknown as readonly Step[]).flatMap(({ id, type, provider, profile }) => type === "agent" && typeof provider === "string" ? [{ id, provider, profile }] : []);
  return [...new Set(steps.map(({ profile }) => profile))].flatMap((profile) => {
    const mine = steps.filter((step) => step.profile === profile);
    const kept = keptIn(homeOf(own, profile));
    const names = [...new Set(mine.map(({ provider }) => provider))].filter((name) => !(name.toLowerCase() in kept)).sort();
    const said = names.length === 0 ? undefined : answerOf(["weef-plugin", ...names], own, profile) as { readonly unknown?: readonly string[]; readonly has?: readonly string[] } | undefined;
    const { unknown = [], has = [] } = said ?? {};
    return mine.filter(({ provider }) => unknown.includes(provider)).map(({ id, provider }) => ({
      step: id, why: `it names the provider '${provider}', and Hermes knows no such provider${has.length === 0 ? "" : `. Its config has: ${has.join(", ")}`}`,
    }));
  });
}
