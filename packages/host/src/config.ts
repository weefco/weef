// What the owner of this machine has set for weef: one JSON file, which every process reads anew.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { configFile, makeDir } from "./places.ts";
import { because, Refused } from "./refused.ts";

const Config = Schema.Struct({
  /** The format of this file. A file without it is 1, and weef writes it. */
  format: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  /** The harnesses a run may be started on, by the names of their adapters. */
  harnesses: Schema.Record(Schema.String, Schema.Struct({
    /** The file whose default export is the adapter. */
    module: Schema.String,
    /** What goes to every command line of this harness. */
    args: Schema.optionalKey(Schema.Array(Schema.String)),
  })),
  /** The harness of a run whose launch names none. */
  on: Schema.optionalKey(Schema.String),
  /** How many agents of all runs may work at once. 0 is no limit. */
  seats: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** How many seconds apart agents start. */
  paceS: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type Config = typeof Config.Type;

const FORMAT = 1;

const DEFAULT_SEATS = 4;

/** How many agents of all runs may work at once in a config: `0` is no limit, so `Infinity`. */
export const capOf = (config: Config): number => config.seats === 0 ? Infinity : config.seats ?? DEFAULT_SEATS;

const decoded = Schema.decodeUnknownEffect(Schema.fromJsonString(Config));

/** A machine with no file has no harness yet; a file that cannot be read is refused, and never half used. */
export const readConfig: Effect.Effect<Config, Refused> = Effect.suspend(() => {
  const file = configFile();
  if (!existsSync(file)) return Effect.succeed({ harnesses: {} });
  return Effect.gen(function* () {
    const text = yield* Effect.try({
      try: () => readFileSync(file, "utf8"),
      catch: (why) => new Refused(`${file} cannot be used: ${because(why)}`),
    });
    let format: unknown;
    try {
      const raw = JSON.parse(text) as unknown;
      format = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as { readonly format?: unknown }).format : undefined;
    } catch { /* decoded(text) reports why the file cannot be read */ }
    if (typeof format === "number" && format > FORMAT) {
      return yield* Effect.fail(new Refused(`the config file ${file} is in format ${String(format)}, and this weef reads ${String(FORMAT)}: a newer weef made it`, 2, "store_newer"));
    }
    const config = yield* decoded(text).pipe(Effect.mapError((why) => new Refused(`${file} cannot be used: ${why.message}`)));
    // A relative module path is read from the folder of this file, whoever reads it and wherever it runs.
    const here = dirname(file);
    const harnesses = Object.fromEntries(Object.entries(config.harnesses).map(([name, entry]) => [name, { ...entry, module: isAbsolute(entry.module) ? entry.module : resolve(here, entry.module) }]));
    return { ...config, harnesses };
  });
});

/** Whole or not at all, for a process that reads it meanwhile. */
export const writeConfig = (config: Config): Effect.Effect<void, Refused> => Effect.try({
  try: () => {
    const file = configFile();
    makeDir(dirname(file));
    writeFileSync(`${file}.${String(process.pid)}`, `${JSON.stringify({ ...config, format: FORMAT }, null, 2)}\n`);
    renameSync(`${file}.${String(process.pid)}`, file);
  },
  catch: (why) => new Refused(`${configFile()} cannot be written: ${because(why)}`, 2, "home_unwritable"),
});
