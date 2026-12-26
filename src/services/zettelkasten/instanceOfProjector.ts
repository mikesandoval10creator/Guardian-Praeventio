// SPDX-License-Identifier: MIT
// PR F2-2 — Pure projector for `ARTICULO --instance_of--> NORMA_TRONCAL` Zettelkasten edges.
//
// Determinístico, sin Firestore ni LLM. Sigue el patrón de `engineeringControlMitigatesProjector.ts`
// y `horometroMaintenanceFlow.ts`: `CreateInstanceOfEdgeFn` se inyecta por `deps` y cada arista
// se emite best-effort (try/catch por edge).

import type { EdgeType } from './edges.js';
import {
  OHS_NORMATIVA_ARTICLES,
  OHS_NORMATIVA_TRUNKS,
  type ArticleSpec,
  type NormaTrunk,
} from './families/ohsNormativaNodeRegistry.js';

export interface InstanceOfEdgeSpec {
  fromNodeId: string;
  toNodeId: string;
  type: Extract<EdgeType, 'instance_of'>;
  metadata?: Record<string, string | number | boolean | null>;
}

export type CreateInstanceOfEdgeFn = (
  input: InstanceOfEdgeSpec & {
    tenantId: string;
    createdBy: string;
    projectId?: string;
  },
) => Promise<void>;

/**
 * Proyecta aristas `instance_of` desde artículos normativos hacia su cuerpo legal troncal
 * (por ejemplo `norma-DS-594-Art-65 --instance_of--> norma-DS-594`).
 *
 * Reglas:
 * - match unívoco por `source`: si un `source` tiene 0 trunks (ej. los 3 nodos SUSESO)
 *   o >1 trunks (ambiguo), NO se emite (nunca inventar destino).
 * - evita self-loops (`fromNodeId === toNodeId`).
 * - dedupe por par `(fromNodeId, toNodeId)`.
 */
export function projectInstanceOfEdges(
  articles: ReadonlyArray<Pick<ArticleSpec, 'id' | 'source'>>,
  trunks: ReadonlyArray<Pick<NormaTrunk, 'id' | 'source'>>,
): InstanceOfEdgeSpec[] {
  const trunkBySource = new Map<string, string | null>();
  for (const trunk of trunks) {
    const source = typeof trunk.source === 'string' ? trunk.source.trim() : '';
    const trunkId = typeof trunk.id === 'string' ? trunk.id.trim() : '';
    if (!source || !trunkId) continue;
    trunkBySource.set(source, trunkBySource.has(source) ? null : trunkId);
  }

  const edges: InstanceOfEdgeSpec[] = [];
  const seen = new Set<string>();

  for (const article of articles) {
    const articleId = typeof article.id === 'string' ? article.id.trim() : '';
    const source = typeof article.source === 'string' ? article.source.trim() : '';
    if (!articleId || !source) continue;

    const parentId = trunkBySource.get(source);
    if (!parentId || parentId === articleId) continue;

    const dedupeKey = `${articleId}->${parentId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    edges.push({
      fromNodeId: articleId,
      toNodeId: parentId,
      type: 'instance_of',
      metadata: {
        source,
      },
    });
  }

  return edges;
}

/**
 * Proyecta todas las aristas `instance_of` del catálogo OHS & Normativa actual
 * (51 artículos con troncal; los 3 nodos SUSESO sin troncal se omiten).
 */
export function projectCatalogNormativaInstanceOfEdges(): InstanceOfEdgeSpec[] {
  return projectInstanceOfEdges(OHS_NORMATIVA_ARTICLES, OHS_NORMATIVA_TRUNKS);
}

/**
 * Emite un lote de aristas `instance_of` de forma best-effort usando el adaptador
 * inyectado (`CreateInstanceOfEdgeFn`). Un error en una arista no aborta las demás.
 */
export async function emitInstanceOfEdges(
  edges: ReadonlyArray<InstanceOfEdgeSpec>,
  ctx: {
    tenantId: string;
    projectId: string;
    createdBy: string;
  },
  deps: {
    createEdge: CreateInstanceOfEdgeFn;
    onError?: (edge: InstanceOfEdgeSpec, err: unknown) => void;
  },
): Promise<{ emitted: number; failed: number }> {
  let emitted = 0;
  let failed = 0;

  for (const edge of edges) {
    try {
      await deps.createEdge({
        ...edge,
        tenantId: ctx.tenantId,
        projectId: ctx.projectId,
        createdBy: ctx.createdBy,
      });
      emitted += 1;
    } catch (err) {
      failed += 1;
      deps.onError?.(edge, err);
    }
  }

  return { emitted, failed };
}
