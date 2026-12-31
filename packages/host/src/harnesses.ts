// The harnesses that this machine has an adapter for: those in the config, and those installed beside weef, which the host knows by
// these names and by nothing else.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type { Adapter, Session, Talk } from "./adapter.ts";
import { readConfig, writeConfig, type Config } from "./config.ts";
import { Refused } from "./refused.ts";

/** An adapter with what the owner of the machine adds to its command lines. */
type Fitted = { readonly adapter: Adapter; readonly args: readonly string[] };

const MEMBERS = { name: "string", refuse: "function", start: "function", hear: "function", keepsMaxTurns: "boolean" } as const satisfies Partial<Record<keyof Adapter, string>>;

type Manifest = { readonly name?: string; readonly peerDependencies?: Readonly<Record<string, string>> };
const manifestIn = (dir: string): Manifest => {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Manifest;
  } catch {
    return {};
  }
};
const HOST = join(import.meta.dirname, "..");
const HOST_NAME = manifestIn(HOST).name ?? "";
/** weef's own adapters are published in this scope, each as `weef-` and the name of its harness. */
const SCOPE = "@weefco";
const PREFIX = "weef-";

/** A module by its name, as the host itself would import it. Throws when there is none. */
const besideHost = (name: string): string => fileURLToPath(import.meta.resolve(name));

/** The packages of that scope that name the host in their `peerDependencies`, looked for in every `node_modules` that an import of the
 *  host goes through, and never in the folder that weef is started in. */
const adapterPackages = (): readonly string[] => {
  const found = new Set<string>();
  for (let at = HOST; at !== dirname(at); at = dirname(at)) {
    const scope = join(at, "node_modules", SCOPE);
    if (!existsSync(scope)) continue;
    for (const entry of readdirSync(scope)) {
      if (Object.hasOwn(manifestIn(join(scope, entry)).peerDependencies ?? {}, HOST_NAME)) found.add(`${SCOPE}/${entry}`);
    }
  }
  return [...found].sort();
};

const adapterIn = (file: string): Effect.Effect<Adapter, Refused> => Effect.gen(function* () {
  if (!existsSync(file)) return yield* Effect.fail(new Refused(`there is no adapter file ${file}: add it again with weef harnesses --add <module of an adapter>`));
  const loaded = yield* Effect.tryPromise({
    try: () => import(pathToFileURL(file).href) as Promise<{ readonly default?: Readonly<Record<string, unknown>> }>,
    catch: (cause) => new Refused(`the adapter in ${file} cannot be loaded: ${cause instanceof Error ? cause.message : String(cause)}`),
  });
  const wrong = Object.entries(MEMBERS).filter(([member, type]) => typeof loaded.default?.[member] !== type).map(([member]) => member);
  if (wrong.length > 0) return yield* Effect.fail(new Refused(`the default export of ${file} is no adapter: it needs ${wrong.join(", ")}`));
  return loaded.default as unknown as Adapter;
});

/** The adapters installed beside the host by their names, and for one that cannot be loaded, by the harness in the name of its package, why. */
const beside: Effect.Effect<ReadonlyMap<string, Result.Result<Adapter, Refused>>> = Effect.suspend(() => Effect.map(
  Effect.forEach(adapterPackages(), (name) => Effect.map(
    Effect.result(Effect.flatMap(Effect.try({ try: () => besideHost(name), catch: () => new Refused(`the package ${name} has no module to load`) }), adapterIn)),
    (one) => [Result.isSuccess(one) ? one.success.name : basename(name).replace(PREFIX, ""), one] as const,
  )),
  (all) => new Map(all),
));

/** The harnesses whose adapters are installed beside the host. */
export const installedHarnesses: Effect.Effect<readonly string[]> = Effect.map(beside, (all) => [...all].flatMap(([name, one]) => Result.isSuccess(one) ? [name] : []));

/** The harness of this name, or the one that the config prefers when none is named, or the only one in the config, or the only one
 *  installed. */
export const harnessOf = (asked: string | undefined): Effect.Effect<Fitted, Refused> => Effect.gen(function* () {
  const { harnesses, on } = yield* readConfig;
  const set = Object.keys(harnesses);
  const installed = yield* installedHarnesses;
  const known = set.length > 0 ? set : installed;
  const name = asked ?? on ?? (known.length === 1 ? known[0] : undefined);
  const has = [...(set.length === 0 ? [] : [`set ${set.join(", ")}`]), ...(installed.length === 0 ? [] : [`installed ${installed.join(", ")}`])];
  if (name === undefined) {
    return yield* Effect.fail(new Refused(has.length > 0 ? `say which harness is to run it, with --on: ${has.join("; ")}`
      : `this machine has no harness for weef: bun add -g ${SCOPE}/${PREFIX}<harness>, or weef harnesses --add <module of an adapter>`));
  }
  const entry = Object.hasOwn(harnesses, name) ? harnesses[name] : undefined;
  if (entry !== undefined) return { adapter: yield* adapterIn(entry.module), args: entry.args ?? [] };
  const found = (yield* beside).get(name);
  if (found !== undefined) return { adapter: yield* Effect.fromResult(found), args: [] };
  const how = /^[a-z0-9][a-z0-9._-]*$/u.test(name) ? `bun add -g ${SCOPE}/${PREFIX}${name}` : "weef harnesses --add <module of an adapter>";
  return yield* Effect.fail(new Refused(`this machine has no harness '${name}' for weef: ${[...has, how].join("; ")}`));
});

/** Makes an adapter known, by its file or by the name of its package, which is looked for beside the host and then from the folder
 *  `from`; what was set for that name stays. */
export const addHarness = (module: string, from: string): Effect.Effect<string, Refused> => Effect.gen(function* () {
  const path = resolve(from, module);
  const file = yield* Effect.try({
    try: () => {
      if (!existsSync(path)) {
        try {
          return besideHost(module);
        } catch {
          return createRequire(join(from, "from.js")).resolve(module);
        }
      }
      return statSync(path).isDirectory() ? undefined : path;
    },
    catch: () => new Refused(`there is no file and no package '${module}' beside weef or in ${from}`),
  });
  if (file === undefined) return yield* Effect.fail(new Refused(`'${module}' is a folder: name the file of the adapter in it`));
  const { name } = yield* adapterIn(file);
  const config: Config = yield* readConfig;
  yield* writeConfig({ ...config, harnesses: { ...config.harnesses, [name]: { ...config.harnesses[name], module: file } } });
  return name;
});

/** Every adapter of this machine that can be loaded, those in the config first. */
const adaptersHere: Effect.Effect<readonly Adapter[], Refused> = Effect.gen(function* () {
  const { harnesses } = yield* readConfig;
  const set = yield* Effect.forEach(Object.values(harnesses), ({ module }) => Effect.result(adapterIn(module)));
  return [...set, ...(yield* beside).values()].flatMap((one) => Result.isSuccess(one) ? [one.success] : []);
});

/** The variables by which a program finds the session around it, of every harness here. An agent is started without them. */
export const sessionVariables: Effect.Effect<readonly string[], Refused> = Effect.map(adaptersHere, (all) => all.flatMap(({ session }) => session === undefined ? [] : [session.env]));

/** The home of the harness that this process is set to use, or nothing for the one it uses by itself. */
export const homeNow = ({ home }: Adapter): string | undefined => home === undefined ? undefined : process.env[home] || undefined;

/** A session as the host names it: `<harness>:<id>`, and `<harness>:<home>#<id>` for one of a harness that was set to use a home. */
const sessionNamed = (harness: string, { id, home }: Session): string => `${harness}:${home === undefined ? "" : `${home}#`}${id}`;

/** The session that has this name, and its harness. */
export const sessionOf = (owner: string): Session & { readonly harness: string } => {
  const [, harness = "", home, id = ""] = /^([^:]*):(?:(.*)#)?([^#]*)$/su.exec(owner) ?? [];
  return { harness, id, ...(home === undefined ? {} : { home }) };
};

/** The way to the session of this name, when its harness has one. */
export const wayTo = (owner: string): Effect.Effect<{ readonly talk: Talk; readonly to: Session } | undefined> => {
  const { harness, ...to } = sessionOf(owner);
  return Effect.map(Effect.option(harnessOf(harness)), (found) => {
    const talk = found._tag === "Some" ? found.value.adapter.talk : undefined;
    return talk === undefined ? undefined : { talk, to };
  });
};

/** The session that asks, by the `_meta` of its MCP call or by the environment. Nothing for a person at a shell. */
export const sessionThatAsks = (meta: Readonly<Record<string, unknown>> = {}): Effect.Effect<string | undefined, Refused> => Effect.map(adaptersHere, (all) => {
  const found = (idIn: (session: NonNullable<Adapter["session"]>) => unknown): string | undefined => all.flatMap((adapter) => {
    const { name, session } = adapter;
    const id = session === undefined ? undefined : idIn(session);
    const home = homeNow(adapter);
    return typeof id === "string" && id !== "" ? [sessionNamed(name, { id, ...(home === undefined ? {} : { home }) })] : [];
  })[0];
  return found((session) => session.meta === undefined ? undefined : meta[session.meta]) ?? found((session) => process.env[session.env]);
});
