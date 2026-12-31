import type { Graph, NodeId } from "../grammar/types.ts";
import { isJsonObject } from "../json.ts";
import { fanoutWireRow } from "./fanout.ts";
import { fansOf, itemRowsOf } from "./resolve.ts";
import { decodeWave, type RunWave } from "./run-state.ts";
import type { RunPaths } from "./run-step.ts";
import { recordWireDoc } from "./state.ts";

const WORK_SEGMENT = "work";

const NODES_SEGMENT = "nodes";

/** One file a run leaves: its path under the run dir, and the bytes it must hold. */
export type RunFile = { readonly path: string; readonly text: string };

export const runFile = (path: string, value: unknown): RunFile => ({ path, text: `${JSON.stringify(value, null, 2)}\n` });

/** The id verbatim, so a legal id cannot collide with another's file. */
const recordPath = (id: NodeId, index?: number): string =>
  `${NODES_SEGMENT}/${id}${index === undefined ? "" : `.${String(index)}`}.json`;

/** `runDir` is absolute, and so is every path here: a child reads them from its own work dir. */
export function runPaths(runDir: string): RunPaths {
  const nodeWorkDir: RunPaths["nodeWorkDir"] = (node, index) =>
    `${runDir}/${WORK_SEGMENT}/${node.replace(/[^A-Za-z0-9_.-]/gu, "_")}${index === undefined ? "" : `.${String(index)}`}`;
  return {
    runDir,
    nodesDir: `${runDir}/${NODES_SEGMENT}/`,
    nodeWorkDir,
    itemWorkDir: (node, index) => nodeWorkDir(node.id, node.type === "agent" && node.fanout !== undefined ? index : undefined),
    nodeRecordFile: (id) => `${runDir}/${recordPath(id)}`,
    memberRecordFile: (fan, index) => `${runDir}/${recordPath(fan, index)}`,
  };
}

/** Written again whenever a store is opened, so what an older build left under other names is gone before an
 *  agent can read it. */
export function recordFiles(checkpoint: RunWave, graph: Graph): RunFile[] {
  const { records, rows } = decodeWave(checkpoint, graph);
  const fans = fansOf(graph.nodes);
  return [
    ...[...records].flatMap(([id, record]) => [
      runFile(recordPath(id), recordWireDoc(record)),
      ...(fans.has(id) ? itemRowsOf(record.output) ?? [] : []).flatMap((row, index) => isJsonObject(row) ? [runFile(recordPath(id, index), row)] : []),
    ]),
    ...[...rows].flatMap(([id, items]) => [...items].map(([index, row]) => runFile(recordPath(id, index), fanoutWireRow(row)))),
  ];
}
