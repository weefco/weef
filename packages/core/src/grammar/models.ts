import { ROUTE_VERIFIED_KEY, type JsonValue } from "./types.ts";
import { isJsonObject, pyList, pyRepr, pyStr } from "../json.ts";
import { aliasTarget, seatProvider, type ModelCatalog, type ValidateEnv } from "./env.ts";
import type { GraphError, ResolvedRoutes, Route } from "./errors.ts";
import { arr, isStr, nodeId, obj, strOrEmpty, truthy } from "./wire.ts";
import type { Dict } from "./wire.ts";

/** A step may name a profile that the host has, and a host that serves none refuses it whatever it names. */
export function profileErrors(baked: Dict, { serves }: ValidateEnv): GraphError[] {
  const names = serves?.profile;
  const why = names === undefined ? "weef has no profiles" : `this host has ${pyList([...names].sort())}`;
  return arr(baked["nodes"]).flatMap((n) =>
    !isJsonObject(n) || !("profile" in n) || n["type"] !== "agent" || names?.includes(String(n["profile"])) === true ? [] : [{
      node: isStr(n["id"]) ? nodeId(n["id"]) : null,
      field: "profile",
      msg: `profile ${pyRepr(n["profile"])} cannot be used: ${why}`,
    }]);
}

const BEDROCK_PREFIXES = ["global.", "us.", "eu.", "apac.", "ap.", "au.", "jp.", "ca.", "sa.", "me.", "af.", "anthropic."];

function canonicalModelId(model: string | undefined, provider: string | undefined): string {
  let m = strOrEmpty(model).trim().toLowerCase();
  if (m === "") return "";
  const prov = strOrEmpty(provider).trim().toLowerCase();
  if (prov !== "" && m.startsWith(`${prov}/`)) m = m.slice(prov.length + 1);
  if (prov === "anthropic" && m.startsWith("claude-") && !BEDROCK_PREFIXES.some((p) => m.startsWith(p))) {
    m = m.replace(/\./gu, "-");
  }
  return m;
}
function routeIdsEqual(a: string | undefined, b: string | undefined, provider: string | undefined): boolean {
  const ca = canonicalModelId(a, provider);
  const cb = canonicalModelId(b, provider);
  return ca !== "" && cb !== "" && ca === cb;
}

/** Provider names this host routes: every name its table declares, plus the provider prefix of every
 *  alias or tier target — deliberately not a whole provider catalogue. */
function routedProviders(models: ModelCatalog): Set<string> {
  const names = new Set<string>(Object.keys(models.providers));
  for (const target of [...Object.values(models.aliases), ...Object.values(models.tiers)]) {
    const at = target.indexOf("/");
    if (at > 0 && at < target.length - 1) names.add(seatProvider(models, target.slice(0, at).trim()));
  }
  return names;
}

/** The tier's target, then the alias's, then `""` for nothing at all. */
function seatTarget(models: ModelCatalog, name: string): string {
  const aimed = Object.hasOwn(models.tiers, name) ? models.tiers[name] : undefined;
  const aliased = Object.hasOwn(models.aliases, name) ? models.aliases[name] : undefined;
  return aimed ?? aliased ?? "";
}

/** The (provider, model) at the end of the seat's alias/tier chain, following bare targets; a cycle
 *  ends on the word it stopped on. */
function chainEnd(models: ModelCatalog, name: string): { provider: string | null; model: string | null } {
  let current = name.trim();
  const seen = new Set<string>();
  while (current !== "" && !seen.has(current)) {
    seen.add(current);
    const target = seatTarget(models, current);
    if (target.trim() === "") return { provider: null, model: current };
    const at = target.indexOf("/");
    const prefix = target.slice(0, at).trim();
    const rest = target.slice(at + 1).trim();
    if (at > 0 && prefix !== "" && rest !== "") return { provider: seatProvider(models, prefix), model: rest };
    current = target;
  }
  return { provider: null, model: current };
}

export function modelPolicyRows(baked: Dict, env: ValidateEnv): GraphError[] {
  const policy = obj(baked["model_policy"]) ?? {};
  const forbidden = new Set<string>([...arr(policy["forbidden_models"]).filter(isStr), ...env.models.forbiddenModels]);
  const errs: GraphError[] = [];
  for (const node of arr(baked["nodes"])) {
    if (!isJsonObject(node) || node["type"] !== "agent") continue;
    const nid = isStr(node["id"]) ? nodeId(node["id"]) : null;
    const requested = isStr(node["model"]) ? node["model"] : undefined;
    if (policy["require_model"] === true && !truthy(requested)) {
      errs.push({ node: nid, field: "model", msg: "model policy requires an explicit model" });
    }
    if (forbidden.size === 0 || !requested) continue;
    // The EFFECTIVE route: a name the host table resolves is measured as the route it resolves to, INCLUDING the provider.
    const end = chainEnd(env.models, requested);
    const effective = end.model ?? requested;
    const candidates = new Set<string>([requested, effective]);
    const written = isStr(node["provider"]) ? node["provider"] : undefined;
    if (written !== undefined && !requested.includes("/")) candidates.add(`${written}/${requested}`);
    if (effective.includes("/")) candidates.add(effective.slice(effective.indexOf("/") + 1));
    const provider = written ?? (end.provider ?? undefined);
    const banned = [...forbidden];
    if (banned.some((c) => candidates.has(c)) || banned.some((b) => [...candidates].some((c) => routeIdsEqual(c, b, provider)))) {
      errs.push({ node: nid, field: "model", msg: `model policy: node ${pyStr(nid)} resolves to forbidden model ${pyRepr(effective)}` });
    }
  }
  return errs;
}

/** Refuses a `tier` written beside a `model` unless the model is the tier's own target; asked only of the graph as its author sent it. */
export function routeIntentRows(document: Dict, env: ValidateEnv): GraphError[] {
  const tiers = env.models.tiers;
  const rows: GraphError[] = [];
  for (const node of arr(document["nodes"])) {
    if (!isJsonObject(node) || node["type"] !== "agent") continue;
    const tier = node["tier"];
    const model = node["model"];
    if (tier === undefined || tier === null || model === undefined || model === null) continue;
    // A node that carries the alive-proof stamp only the door writes is the door's own, whatever its pair.
    if (node[ROUTE_VERIFIED_KEY] !== undefined && node[ROUTE_VERIFIED_KEY] !== null) continue;
    const target = Object.hasOwn(tiers, String(tier)) ? tiers[String(tier)] : undefined;
    if (target === model) continue;
    rows.push({
      node: isStr(node["id"]) ? nodeId(node["id"]) : null,
      field: "tier",
      msg: `tier ${pyRepr(tier)} rides beside model ${pyRepr(model)} — a tier is a route selector, not a `
        + `receipt; send ONE of them, or the tier's own target. Tiers: ${pyList(Object.keys(tiers).sort())}`,
    });
  }
  return rows;
}

/** A def whose name the host table resolves is REWRITTEN in place with the route that will serve it: these bytes are what
 *  the launch stores. `graphDefaults` is the block the caller baked from, and its provider is what the bake spread over
 *  every def before this ran, so a def byte equal to `graphDefaults.provider` marks an inherited pin, not an author's.
 *  The seat's chain outranks an inherited pin, never an author's. */
export function resolveModels(
  baked: Dict, env: ValidateEnv, graphDefaults: Dict | undefined,
): { rows: GraphError[]; routes: ResolvedRoutes } {
  const rows: GraphError[] = [];
  const routes: ResolvedRoutes = {};
  const models = env.models;
  // Each alias, the seat default, and every tier TARGET: a baked def names its target, not the tier.
  const known = new Set<string>([
    ...Object.keys(models.aliases),
    ...(models.defaultModel === null ? [] : [models.defaultModel]),
    ...Object.values(models.tiers).filter((target) => target.trim() !== ""),
  ]);
  const routed = routedProviders(models);
  const declared = graphDefaults?.["provider"];
  const defaultProvider = isStr(declared) && declared.trim() !== "" ? declared : undefined;
  const requests: { node: Dict }[] = [];
  for (const raw of arr(baked["nodes"])) {
    if (!isJsonObject(raw) || raw["type"] !== "agent") continue;
    const n = raw as Record<string, JsonValue>;
    const nid = isStr(n["id"]) ? nodeId(n["id"]) : null;
    const requestedModel = isStr(n["model"]) ? n["model"] : undefined;
    const written = isStr(n["provider"]) ? n["provider"] : undefined;
    let m = requestedModel;
    let tier: string | null = null;
    const aimed = m === undefined ? undefined : Object.hasOwn(models.tiers, m) ? models.tiers[m] : undefined;
    if (m !== undefined && aimed !== undefined) {
      // A named tier is baked to its target here; the tier key stays as the witness.
      tier = m;
      m = aimed.trim();
      n["model"] = m;
      n["tier"] = tier;
    }
    if (m && !(m.includes("/") || known.has(m) || written)) {
      const tierNames = Object.keys(models.tiers).sort();
      const aliasNames = [...known].sort();
      const lists = [
        ...(tierNames.length > 0 ? [`tiers: ${pyList(tierNames)}`] : []),
        ...(aliasNames.length > 0 ? [`aliases: ${pyList(aliasNames)}`] : []),
      ];
      const listed = lists.length > 0 ? `; ${lists.join("; ")}` : "";
      rows.push({
        node: nid,
        field: "model",
        msg: `node ${pyRepr(nid)}: unknown model ${pyRepr(m)} — not a tier, alias, or provider/model id; `
          + `a model is named <provider>/<model>, and short names come from the file that WEEF_MODEL_TABLE names${listed}`,
      });
      return { rows, routes };
    }
    // The chain the AUTHOR's name ends at — the author's byte, not the baked target.
    const end = requestedModel === undefined ? { provider: null, model: null } : chainEnd(models, requestedModel);
    let claimed = written === undefined ? undefined : seatProvider(models, written);
    let resolvedModel: string | null = m ?? null;
    if (m && end.provider !== null && (claimed === undefined || end.provider === claimed || written === defaultProvider)) {
      claimed = end.provider;
      resolvedModel = end.model ?? m;
      n["provider"] = claimed;
      n["model"] = resolvedModel;
    } else if (claimed !== undefined) {
      n["provider"] = claimed;
    } else if (m && tier === null && seatTarget(models, m) === "" && m.includes("/")) {
      // A literal `provider/model` with no `provider:` splits only under a prefix this host routes.
      const cut = m.indexOf("/");
      const prefix = m.slice(0, cut).trim();
      const rest = m.slice(cut + 1).trim();
      if (prefix !== "" && rest !== "" && routed.has(prefix)) {
        claimed = seatProvider(models, prefix);
        n["provider"] = claimed;
        n["model"] = rest;
        resolvedModel = rest;
      }
    }
    // A model written as `<its own provider>/<rest>` carries the provider twice: strip the prefix.
    const curModel = isStr(n["model"]) ? n["model"] : m;
    if (curModel && claimed && curModel.startsWith(`${claimed}/`) && curModel.length > claimed.length + 1) {
      n["model"] = curModel.slice(claimed.length + 1);
      resolvedModel = n["model"] as string;
    }
    if (nid !== null) {
      routes[nid] = {
        requested: { provider: written ?? null, model: requestedModel ?? null } satisfies Route,
        resolved: { provider: claimed ?? null, model: resolvedModel } satisfies Route,
      };
    }
    requests.push({ node: n });
  }
  // Reasoning is NOT re-checked here: the node ladder and the `defaults` rule already refused any level outside the env's ladder.
  const dead = new Map<string, string[]>();
  for (const { node } of requests) {
    const m = isStr(node["model"]) ? node["model"] : "";
    const target = m === "" ? undefined : aliasTarget(env, m);
    if (target !== undefined && strOrEmpty(target).trim() === "") {
      const nid = isStr(node["id"]) ? node["id"] : "";
      dead.set(m, [...(dead.get(m) ?? []), nid]);
    }
  }
  if (dead.size > 0) {
    const listed = [...dead]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([m, ids]) => `${pyRepr(m)} (nodes: ${ids.join(", ")})`)
      .join("; ");
    rows.push({
      node: null,
      field: "model",
      msg: `model preflight: ${listed} — dead alias: the name resolves to nothing (empty alias target in the model table). Fix the aliases in the file that WEEF_MODEL_TABLE names or repoint these nodes. Note: preflight proves RESOLUTION, not liveness — a literal model id is never checked for reachability and is left as-is.`,
    });
  }
  return { rows, routes };
}