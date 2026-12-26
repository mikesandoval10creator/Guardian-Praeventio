// SPDX-License-Identifier: MIT
// PR F2-5 — Pure projector for initial project seed graph edges (`regulates` + `requires`).
//
// Conecta los nodos que el sembrador ya crea al nacer un proyecto nuevo (evitando
// que el grafo parta con ~29 nodos y 0 aristas), respetando el vocabulario existente:
//   - `NORMATIVE --regulates--> RISK`
//   - `RISK --requires--> EPP`
//
// Reglas estrictas (mismo criterio que F2-1..F2-4):
//   - Solo relaciones del catálogo existente (`regulates`, `requires`).
//   - Ambos extremos deben existir en los nodos sembrados (nunca inventa destinos).
//   - Determinista: ordena por `(type, fromNodeId, toNodeId)`.
//   - Sin self-loops ni duplicados. Y sin casts de tipo laxos.
//
// Nota de persistencia en `nodeSeedService.ts`:
//   `createGraphNode` y `connectGraphNodes` (`graphMutations.ts`) encolan en la MISMA
//   cola FIFO (`offlineSync.enqueue`). Al drenar hacia `POST /api/zettelkasten/graph/connections`,
//   el servidor valida en transacción que ambos nodos existan en el proyecto, actualiza
//   `connections[]` recíproco, persiste la arista tipada y escribe `auditServerEvent`.
//   Encolar las aristas DESPUÉS del bucle de creación garantiza el orden FIFO y el
//   try/catch por arista asegura degradación best-effort sin romper el alta del proyecto.

import { NodeType } from '../../types/index.js';
import type { EdgeType } from './edges.js';

export type SeedEdgeType = Extract<EdgeType, 'regulates' | 'requires'>;

export interface SeedGraphNodeInput {
  id: string;
  type: NodeType | string;
  title?: string;
}

export interface SeedEdgeSpec {
  fromNodeId: string;
  toNodeId: string;
  type: SeedEdgeType;
  metadata?: Record<string, string | number | boolean | null>;
}

export type ConnectSeedNodesFn = (
  fromId: string,
  toId: string,
  projectId: string,
  type: SeedEdgeType,
) => Promise<void>;

/**
 * Proyecta aristas `regulates` (NORMATIVE -> RISK) y `requires` (RISK -> EPP)
 * entre los nodos recién creados por un sembrador de proyecto.
 *
 * Si falta alguno de los extremos (ej. un seed que solo crea riesgos como
 * `buildProjectSeeds` sin normas ni EPP), retorna `[]` sin inventar destinos.
 */
export function projectSeedGraphEdges(
  nodes: ReadonlyArray<SeedGraphNodeInput>,
): SeedEdgeSpec[] {
  const normatives: string[] = [];
  const risks: string[] = [];
  const epps: string[] = [];
  const seenNodeIds = new Set<string>();

  for (const node of nodes) {
    const id = typeof node.id === 'string' ? node.id.trim() : '';
    if (!id || seenNodeIds.has(id)) continue;
    seenNodeIds.add(id);

    if (node.type === NodeType.NORMATIVE) {
      normatives.push(id);
    } else if (node.type === NodeType.RISK) {
      risks.push(id);
    } else if (node.type === NodeType.EPP) {
      epps.push(id);
    }
  }

  if (risks.length === 0) return [];

  normatives.sort((a, b) => a.localeCompare(b));
  risks.sort((a, b) => a.localeCompare(b));
  epps.sort((a, b) => a.localeCompare(b));

  const edges: SeedEdgeSpec[] = [];
  const seenEdges = new Set<string>();

  const pushEdge = (fromNodeId: string, toNodeId: string, type: SeedEdgeType) => {
    if (fromNodeId === toNodeId) return;
    const key = `${fromNodeId}->${toNodeId}:${type}`;
    if (seenEdges.has(key)) return;
    seenEdges.add(key);

    if (type === 'regulates') {
      edges.push({ fromNodeId, toNodeId, type: 'regulates' });
    } else {
      edges.push({ fromNodeId, toNodeId, type: 'requires' });
    }
  };

  for (const normativeId of normatives) {
    for (const riskId of risks) {
      pushEdge(normativeId, riskId, 'regulates');
    }
  }

  for (const riskId of risks) {
    for (const eppId of epps) {
      pushEdge(riskId, eppId, 'requires');
    }
  }

  edges.sort((a, b) => {
    const typeCmp = a.type.localeCompare(b.type);
    if (typeCmp !== 0) return typeCmp;
    const fromCmp = a.fromNodeId.localeCompare(b.fromNodeId);
    if (fromCmp !== 0) return fromCmp;
    return a.toNodeId.localeCompare(b.toNodeId);
  });

  return edges;
}

/**
 * Emite las aristas proyectadas de forma best-effort vía `connectNodes` inyectado
 * (por ejemplo `connectGraphNodes`). Un fallo en una arista no aborta las demás.
 */
export async function emitSeedGraphEdges(
  edges: ReadonlyArray<SeedEdgeSpec>,
  projectId: string,
  deps: {
    connectNodes: ConnectSeedNodesFn;
    onError?: (edge: SeedEdgeSpec, err: unknown) => void;
  },
): Promise<{ emitted: number; failed: number }> {
  let emitted = 0;
  let failed = 0;

  for (const edge of edges) {
    try {
      await deps.connectNodes(edge.fromNodeId, edge.toNodeId, projectId, edge.type);
      emitted += 1;
    } catch (err) {
      failed += 1;
      deps.onError?.(edge, err);
    }
  }

  return { emitted, failed };
}
