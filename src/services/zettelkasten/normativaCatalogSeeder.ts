// SPDX-License-Identifier: MIT
// PR F8-1 (Ola 4) — Batch seeder for OHS_NORMATIVA_NODES + instanceOfProjector.
//
// Puro y desacoplado de Firestore/Express (inyección de `writeNodes` y
// `createEdge`). Excluye del sembrado activo las 2 entradas marcadas como
// obsoleta/placeholder (`norma-OHSAS-18001`, `norma-art`) SIN eliminarlas del
// catálogo (541 nodos intactos). Resultado: 78 normas activas (24 troncales +
// 54 artículos) y 51 aristas `instance_of` (`artículo -> troncal`).

import { OHS_NORMATIVA_NODES } from './families/ohsNormativaNodeRegistry.js';
import {
  emitInstanceOfEdges,
  projectCatalogNormativaInstanceOfEdges,
  type CreateInstanceOfEdgeFn,
  type InstanceOfEdgeSpec,
} from './instanceOfProjector.js';
import type { WriteContext, WriteResult } from './persistence/writeNode.js';
import type { RiskNodePayload, RiskNodeType } from './types.js';

/**
 * Entradas excluidas del sembrado activo (derogada o placeholder genérico).
 * Permanecen en `OHS_NORMATIVA_NODES` para trazabilidad histórica y del catálogo.
 */
export const OBSOLETE_OR_PLACEHOLDER_NORMATIVE_IDS: ReadonlySet<string> = new Set([
  'norma-OHSAS-18001',
  'norma-art',
]);

/** 78 normas activas (24 cuerpos legales troncales + 54 artículos específicos). */
export const ACTIVE_OHS_NORMATIVA_NODES = OHS_NORMATIVA_NODES.filter(
  (node) => !OBSOLETE_OR_PLACEHOLDER_NORMATIVE_IDS.has(node.id),
);

export const NORMATIVA_SEED_CHUNK_SIZE = 25;

export interface NormativaSeedEntry {
  readonly catalogId: string;
  readonly payload: RiskNodePayload;
}

/**
 * Construye los 78 payloads deterministas para sembrar el catálogo normativo
 * activo en un proyecto.
 */
export function buildNormativaSeedEntries(projectId: string): NormativaSeedEntry[] {
  return ACTIVE_OHS_NORMATIVA_NODES.map((spec) => ({
    catalogId: spec.id,
    payload: {
      title: spec.description,
      description: `${spec.description} (Fuente: ${spec.source}).`,
      type: spec.id as RiskNodeType,
      severity: 'info',
      metadata: {
        source: spec.source,
        kind: 'normative',
        catalogSeed: true,
        canonicalCatalogId: spec.id,
      },
      connections: [projectId],
      references: [spec.source],
    },
  }));
}

export interface NormativaCatalogSeedResult {
  nodesWritten: number;
  edgesEmitted: number;
  edgesFailed: number;
}

/**
 * Siembra el catálogo activo de normas (78 nodos en chunks de 25) y proyecta
 * sus 51 aristas `instance_of` (`artículo -> norma troncal`) usando los IDs
 * reales devueltos por `deps.writeNodes`.
 */
export async function seedNormativaCatalogToProject(
  ctx: {
    projectId: string;
    tenantId?: string;
    createdBy: string;
  },
  deps: {
    writeNodes: (nodes: RiskNodePayload[], writeCtx: WriteContext) => Promise<WriteResult>;
    createEdge?: CreateInstanceOfEdgeFn;
    onEdgeError?: (edge: InstanceOfEdgeSpec, err: unknown) => void;
  },
): Promise<NormativaCatalogSeedResult> {
  const entries = buildNormativaSeedEntries(ctx.projectId);
  const nodeIdByCatalogId = new Map<string, string>();

  for (let offset = 0; offset < entries.length; offset += NORMATIVA_SEED_CHUNK_SIZE) {
    const chunk = entries.slice(offset, offset + NORMATIVA_SEED_CHUNK_SIZE);
    const result = await deps.writeNodes(
      chunk.map((entry) => entry.payload),
      { projectId: ctx.projectId },
    );
    const ids = Array.isArray(result.ids) ? result.ids : [];
    for (let i = 0; i < chunk.length; i++) {
      const persistedId = ids[i];
      if (typeof persistedId === 'string' && persistedId.length > 0) {
        nodeIdByCatalogId.set(chunk[i].catalogId, persistedId);
      }
    }
  }

  let edgesEmitted = 0;
  let edgesFailed = 0;

  if (ctx.tenantId && deps.createEdge) {
    const resolvedEdges: InstanceOfEdgeSpec[] = [];
    for (const edge of projectCatalogNormativaInstanceOfEdges()) {
      const fromNodeId = nodeIdByCatalogId.get(edge.fromNodeId);
      const toNodeId = nodeIdByCatalogId.get(edge.toNodeId);
      if (!fromNodeId || !toNodeId || fromNodeId === toNodeId) continue;
      resolvedEdges.push({
        ...edge,
        fromNodeId,
        toNodeId,
      });
    }

    const emitResult = await emitInstanceOfEdges(
      resolvedEdges,
      {
        tenantId: ctx.tenantId,
        projectId: ctx.projectId,
        createdBy: ctx.createdBy,
      },
      {
        createEdge: deps.createEdge,
        onError: deps.onEdgeError,
      },
    );
    edgesEmitted = emitResult.emitted;
    edgesFailed = emitResult.failed;
  }

  return {
    nodesWritten: nodeIdByCatalogId.size,
    edgesEmitted,
    edgesFailed,
  };
}
