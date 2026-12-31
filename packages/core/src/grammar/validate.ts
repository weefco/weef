import type { GraphError, GraphWarning, ResolvedRoutes, ValidateResult } from "./errors.ts";
import { DoorFault } from "./errors.ts";
import type { ValidateEnv } from "./env.ts";
import type { GateProgram } from "./edges.ts";
import type { NonEmpty } from "./types.ts";
import { obj, type Dict } from "./wire.ts";
import { knobErrors, structuralErrors } from "./rules-graph.ts";
import { ledgerStructuralErrors } from "./rules-ledger.ts";
import { bakeDefaults } from "./bake.ts";
import { graphNodeErrors } from "./rules-node.ts";
import { nonEmpty, parse, toGraph } from "./parse.ts";
import { lintWarnings, p95Warnings, s12Warnings, wallInvariantWarnings } from "./advisories.ts";
import { modelPolicyRows, profileErrors, resolveModels, routeIntentRows } from "./models.ts";
import { runRefScan } from "./runrefs.ts";

function failWith(errors: readonly GraphError[]): Refused {
  const proved = nonEmpty(errors);
  if (proved === undefined) {
    // A caller-contract breach: only a rule family refusing silently arrives here with no rows.
    throw new DoorFault("validate: a refusal was reported with no rows; the rule family that refused must name the defect");
  }
  return { ok: false, errors: proved };
}

/** Parse and admit one wf/1 graph. Pure: every host value arrives in `env`. Error rows carry the node and wire `field`; the set,
 * not the order, is the parity contract. Never asked of a stored graph. */
export function validate(raw: unknown, env: ValidateEnv): ValidateResult {
  const judged = judge(raw, env);
  if (!judged.ok) return judged;
  const { document, baked, warnings } = judged;
  const routed = routeNodes(baked, env);
  if (!routed.ok) return routed;
  return { ok: true, graph: toGraph(document), document, baked, resolvedRoutes: routed.routes, warnings };
}

type Refused = { readonly ok: false; readonly errors: NonEmpty<GraphError> };

type Judged = {
  readonly ok: true;
  readonly document: Dict;
  readonly baked: Dict;
  readonly warnings: readonly (string | GraphWarning)[];
  /** The files the checks of this graph start where they name a program by a bare name. */
  readonly programs: readonly GateProgram[];
};

/** Every rule but the ones about routes, then the defaults bake. The names in `baked` are still the author's; a re-judge after a
 * patch passes `authored: false`, since a model on a baked node may come from `defaults`. */
export function judge(raw: unknown, env: ValidateEnv, { authored } = { authored: true }): Judged | Refused {
  const parsed = parse(raw);
  const warnings: (string | GraphWarning)[] = [];
  if (parsed.envelope !== undefined) {
    warnings.push(...s12Warnings(parsed.envelope.graph, parsed.envelope.meta));
  }
  if (parsed.document === undefined) return failWith(parsed.fatal);
  const graph = parsed.document;
  const errors: GraphError[] = [
    ...structuralErrors(graph, env),
    ...knobErrors(graph),
    ...parsed.nodeRows,
  ];

  const programs: GateProgram[] = [];
  errors.push(...graphNodeErrors(parsed.nodes, env, graph["defaults"], (program) => { programs.push(program); }));
  if (authored) errors.push(...routeIntentRows(graph, env));
  errors.push(...runRefScan(graph, parsed.nodes));
  errors.push(...ledgerStructuralErrors(graph));
  if (errors.length > 0) return failWith(errors);

  const baked = bakeDefaults(graph);
  warnings.push(...p95Warnings(baked), ...wallInvariantWarnings(baked), ...lintWarnings(baked, env));
  return { ok: true, document: graph, baked, warnings, programs };
}

/** Settle the route of every agent and write it into the nodes of `baked`, which a launch stores: run it once, after the last
 * change to a node. */
export function routeNodes(baked: Dict, env: ValidateEnv): { readonly ok: true; readonly routes: ResolvedRoutes } | Refused {
  const profileRows = profileErrors(baked, env);
  if (profileRows.length > 0) return failWith(profileRows);
  const policyRows = modelPolicyRows(baked, env);
  if (policyRows.length > 0) return failWith(policyRows);
  // The graph's own defaults block, as data: after the bake no def byte tells an inherited pin from an authored one.
  const { rows, routes } = resolveModels(baked, env, obj(baked["defaults"]));
  return rows.length > 0 ? failWith(rows) : { ok: true, routes };
}
