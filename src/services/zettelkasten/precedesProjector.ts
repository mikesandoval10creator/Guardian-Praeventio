// SPDX-License-Identifier: MIT
// PR F2-4 — Pure projector for `NODE_A --precedes--> NODE_B` temporal Zettelkasten edges
// across the 7-stage incident PDCA chain (`incidentLessonTrainingFlow.ts`).
//
// DECISIÓN DE DISEÑO (Regla #4 de `edges.ts` — no duplicar tipos existentes):
// `precedes` NO duplica `causes`/`derived_from` en la cadena de incidente por 3 hechos medidos
// en `src/services/zettelkasten/flows/incidentLessonTrainingFlow.ts`:
//   1. Eje y dirección distintos: `derived_from` apunta hacia atrás (hijo -> padre) para expresar
//      procedencia y `causes` sólo conecta `incident-reported -> investigation-opened`. Ninguno
//      expresa el orden temporal real del reloj (`t1 <= t2`, inverso `succeeds`).
//   2. Inversiones temporales reales: el flujo no impone monotonicidad sobre los 7 timestamps
//      (`occurredAtIso`, `openedAtIso`, `concludedAtIso`, `publishedAtIso`, `assignedAtIso`,
//      `completedAtIso`, `closedAtIso`); sincronización offline, alertas tempranas o cierres
//      desfasados pueden invertir el orden temporal respecto al orden causal.
//   3. Fan-out multi-trabajador: `onMicrotrainingAssigned` y `onMicrotrainingCompleted` ramifican
//      un nodo por trabajador sin aristas causales entre trabajadores, y `onInvestigationClosed`
//      enlaza a una sola completitud. El eje temporal ordena esos eventos sin duplicar aristas.
//
// Además, `projectPrecedesEdges` acepta `options.existingCausalEdges` para saltear pares
// consecutivos `(a, b)` que ya tengan una arista causal en la misma dirección, evitando
// duplicación mientras conserva inversiones temporales y pares sin arista causal.
//
// Determinístico, sin Firestore ni LLM. Mismo patrón DI que F2-1 / F2-2.

import type { EdgeType } from './edges.js';

export const INCIDENT_STAGE_TIMESTAMP_FIELDS = [
  'occurredAtIso',
  'openedAtIso',
  'concludedAtIso',
  'publishedAtIso',
  'assignedAtIso',
  'completedAtIso',
  'closedAtIso',
] as const;

export type IncidentStageTimestampField = (typeof INCIDENT_STAGE_TIMESTAMP_FIELDS)[number];

export interface PrecedesNodeInput {
  id: string;
  metadata?: Readonly<Record<string, unknown>> | null;
}

export interface PrecedesCausalEdgeRef {
  fromNodeId: string;
  toNodeId: string;
}

export interface ProjectPrecedesOptions {
  /**
   * Aristas causales ya presentes (`causes` / `derived_from` en dirección forward).
   * Cuando se provee, los pares consecutivos `(from, to)` ya cubiertos en la misma
   * dirección se omiten para respetar la Regla #4 del catálogo sin ocultar inversiones
   * temporales (`to -> from`) ni pares sin arista causal.
   */
  existingCausalEdges?: ReadonlyArray<PrecedesCausalEdgeRef>;
}

export interface PrecedesEdgeSpec {
  fromNodeId: string;
  toNodeId: string;
  type: Extract<EdgeType, 'precedes'>;
  metadata?: Record<string, string | number | boolean | null>;
}

export type CreatePrecedesEdgeFn = (
  input: PrecedesEdgeSpec & {
    tenantId: string;
    createdBy: string;
    projectId?: string;
  },
) => Promise<void>;

export interface ExtractedStageTimestamp {
  field: IncidentStageTimestampField;
  iso: string;
  ms: number;
}

/**
 * Extrae el timestamp de etapa desde cualquiera de los 7 campos propios de
 * `incidentLessonTrainingFlow.ts`. Si no existe un ISO parseable finito, retorna `null`
 * (nunca inventa orden temporal).
 */
export function extractIncidentStageTimestamp(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): ExtractedStageTimestamp | null {
  if (!metadata) return null;

  for (const field of INCIDENT_STAGE_TIMESTAMP_FIELDS) {
    const raw = metadata[field];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) continue;
    return { field, iso: trimmed, ms };
  }

  return null;
}

interface IndexedTemporalNode {
  nodeId: string;
  incidentId: string;
  timestampMs: number;
  timestampIso: string;
  timestampField: IncidentStageTimestampField;
}

/**
 * Proyecta aristas temporales `precedes` entre nodos consecutivos de un mismo
 * `metadata.incidentId`, ordenados por su timestamp real de etapa (ASC).
 *
 * Reglas:
 * - Agrupa estrictamente por `metadata.incidentId` (incidentes distintos nunca se cruzan).
 * - Lee los 7 campos de timestamp de etapa; nodos sin timestamp válido se saltean.
 * - Ordena por `timestampMs` ASC; en empate, desempata de forma determinista por
 *   `nodeId.localeCompare(other.nodeId)`.
 * - Si `options.existingCausalEdges` contiene `from -> to`, omite ese par consecutivo
 *   (evita duplicar la misma dirección causal; conserva inversiones temporales).
 * - Sin self-loops y sin duplicar `(a, b)` ni `(b, a)` (el inverso `succeeds` vive en `EDGE_INVERSES`).
 */
export function projectPrecedesEdges(
  nodes: ReadonlyArray<PrecedesNodeInput>,
  options: ProjectPrecedesOptions = {},
): PrecedesEdgeSpec[] {
  const groups = new Map<string, Map<string, IndexedTemporalNode>>();

  for (const node of nodes) {
    const nodeId = typeof node.id === 'string' ? node.id.trim() : '';
    if (!nodeId) continue;

    const rawIncidentId = node.metadata?.incidentId;
    const incidentId = typeof rawIncidentId === 'string' ? rawIncidentId.trim() : '';
    if (!incidentId) continue;

    const extracted = extractIncidentStageTimestamp(node.metadata);
    if (!extracted) continue;

    let byNodeId = groups.get(incidentId);
    if (!byNodeId) {
      byNodeId = new Map<string, IndexedTemporalNode>();
      groups.set(incidentId, byNodeId);
    }

    if (!byNodeId.has(nodeId)) {
      byNodeId.set(nodeId, {
        nodeId,
        incidentId,
        timestampMs: extracted.ms,
        timestampIso: extracted.iso,
        timestampField: extracted.field,
      });
    }
  }

  const existingCausalPairs = new Set<string>();
  for (const edge of options.existingCausalEdges ?? []) {
    const from = typeof edge.fromNodeId === 'string' ? edge.fromNodeId.trim() : '';
    const to = typeof edge.toNodeId === 'string' ? edge.toNodeId.trim() : '';
    if (from && to) {
      existingCausalPairs.add(`${from}->${to}`);
    }
  }

  const edges: PrecedesEdgeSpec[] = [];
  const seenUndirected = new Set<string>();

  const sortedIncidentIds = [...groups.keys()].sort((a, b) => a.localeCompare(b));
  for (const incidentId of sortedIncidentIds) {
    const groupNodes = [...(groups.get(incidentId)?.values() ?? [])];
    if (groupNodes.length < 2) continue;

    groupNodes.sort((a, b) => {
      if (a.timestampMs !== b.timestampMs) return a.timestampMs - b.timestampMs;
      return a.nodeId.localeCompare(b.nodeId);
    });

    for (let i = 0; i < groupNodes.length - 1; i++) {
      const prev = groupNodes[i];
      const next = groupNodes[i + 1];
      if (!prev || !next || prev.nodeId === next.nodeId) continue;

      if (existingCausalPairs.has(`${prev.nodeId}->${next.nodeId}`)) continue;

      const pairKey =
        prev.nodeId.localeCompare(next.nodeId) <= 0
          ? `${prev.nodeId}<->${next.nodeId}`
          : `${next.nodeId}<->${prev.nodeId}`;
      if (seenUndirected.has(pairKey)) continue;
      seenUndirected.add(pairKey);

      edges.push({
        fromNodeId: prev.nodeId,
        toNodeId: next.nodeId,
        type: 'precedes',
        metadata: {
          incidentId,
          fromTimestampIso: prev.timestampIso,
          toTimestampIso: next.timestampIso,
          fromTimestampField: prev.timestampField,
          toTimestampField: next.timestampField,
        },
      });
    }
  }

  return edges;
}

/**
 * Emite un lote de aristas `precedes` de forma best-effort usando el adaptador
 * inyectado (`CreatePrecedesEdgeFn`). Un error en una arista no aborta las demás.
 */
export async function emitPrecedesEdges(
  edges: ReadonlyArray<PrecedesEdgeSpec>,
  ctx: {
    tenantId: string;
    projectId: string;
    createdBy: string;
  },
  deps: {
    createEdge: CreatePrecedesEdgeFn;
    onError?: (edge: PrecedesEdgeSpec, err: unknown) => void;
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
