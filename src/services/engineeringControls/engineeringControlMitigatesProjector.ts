// SPDX-License-Identifier: MIT
// PR F2-1 — Pure projector for `CONTROL --mitigates--> RIESGO` Zettelkasten edges.
//
// Determinístico, sin Firestore ni LLM. Sigue el patrón de `horometroMaintenanceFlow.ts`:
// `CreateMitigatesEdgeFn` se inyecta por `deps` y cada arista se emite best-effort
// (try/catch por edge) para que el flujo operacional nunca se caiga por un fallo de grafo.

import type { EdgeType } from '../zettelkasten/edges.js';
import type { EngineeringControl } from './engineeringControlsInventory.js';

export interface MitigatesControlInput {
  id: string;
  /** ID del nodo ZK del control (`NodeType.CONTROL`). Si falta, se omite. */
  controlNodeId?: string | null;
  /** Categoría de riesgo que mitiga este control. */
  mitigatesRiskCategory: string;
  /** Estado operativo del control. Sólo `'operativo'` emite arista. */
  status: EngineeringControl['status'];
}

export interface MitigatesEdgeSpec {
  fromNodeId: string;
  toNodeId: string;
  type: Extract<EdgeType, 'mitigates'>;
  metadata?: Record<string, string | number | boolean | null>;
}

export type CreateMitigatesEdgeFn = (
  input: MitigatesEdgeSpec & {
    tenantId: string;
    createdBy: string;
    projectId?: string;
  },
) => Promise<void>;

export interface ControlNodeBuildInput {
  controlId: string;
  projectId: string;
  tenantId: string;
  name: string;
  description: string;
  level: string;
  riskCategory: string;
  responsibleUid: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface CanonicalControlNodeDoc {
  id: string;
  type: 'Control';
  title: string;
  description: string;
  tags: string[];
  connections: string[];
  projectId: string;
  tenantId: string;
  graphLayer: 'structural';
  schemaVersion: 6;
  createdAt: string;
  updatedAt: string;
  metadata: {
    sourceType: 'engineering-control';
    canonicalKind: 'engineering-control';
    controlId: string;
    level: string;
    riskCategory: string;
    responsibleUid: string;
    createdBy: string;
  };
}

function sanitizeDocSegment(value: string): string {
  return value.trim().replace(/[^a-zA-Z0-9_-]+/g, '_');
}

/**
 * ID determinístico e idempotente para el nodo `Control` de un `EngineeringControl`
 * en la colección canónica `nodes`.
 */
export function controlNodeIdFor(projectId: string, controlId: string): string {
  return `eng_ctrl_${sanitizeDocSegment(projectId)}_${sanitizeDocSegment(controlId)}`;
}

/**
 * Construye el documento canónico `NodeType.CONTROL` ('Control') para un control
 * de ingeniería. Función pura; el caller decide cuándo persistirlo de forma idempotente.
 */
export function buildControlNodeDoc(input: ControlNodeBuildInput): CanonicalControlNodeDoc {
  const id = controlNodeIdFor(input.projectId, input.controlId);
  return {
    id,
    type: 'Control',
    title: input.name,
    description: input.description,
    tags: ['engineering-control', input.level, input.riskCategory],
    connections: [],
    projectId: input.projectId,
    tenantId: input.tenantId,
    graphLayer: 'structural',
    schemaVersion: 6,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
    metadata: {
      sourceType: 'engineering-control',
      canonicalKind: 'engineering-control',
      controlId: input.controlId,
      level: input.level,
      riskCategory: input.riskCategory,
      responsibleUid: input.responsibleUid,
      createdBy: input.createdBy,
    },
  };
}

/**
 * Proyecta aristas `mitigates` desde controles operativos hacia los nodos `Riesgo`
 * existentes en el proyecto.
 *
 * Reglas:
 * - `control.status !== 'operativo'` => no se emite (un control fuera de servicio no mitiga).
 * - sin `controlNodeId` => no se emite.
 * - si la categoría no tiene nodo riesgo en `riskNodeIdByCategory` => no se emite (no inventa destino).
 * - evita self-loops (`controlNodeId === riskNodeId`).
 * - dedupe: un control emite como máximo UNA arista por par `(controlNodeId, riskNodeId)`.
 */
export function projectMitigatesEdges(
  controls: ReadonlyArray<MitigatesControlInput>,
  riskNodeIdByCategory: ReadonlyMap<string, string>,
): MitigatesEdgeSpec[] {
  const edges: MitigatesEdgeSpec[] = [];
  const seen = new Set<string>();

  for (const control of controls) {
    if (control.status !== 'operativo') continue;

    const controlNodeId = typeof control.controlNodeId === 'string'
      ? control.controlNodeId.trim()
      : '';
    if (!controlNodeId) continue;

    const rawCategory = typeof control.mitigatesRiskCategory === 'string'
      ? control.mitigatesRiskCategory.trim()
      : '';
    if (!rawCategory) continue;

    const riskNodeId =
      riskNodeIdByCategory.get(rawCategory) ??
      riskNodeIdByCategory.get(rawCategory.toLowerCase());
    if (!riskNodeId || riskNodeId === controlNodeId) continue;

    const dedupeKey = `${controlNodeId}->${riskNodeId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    edges.push({
      fromNodeId: controlNodeId,
      toNodeId: riskNodeId,
      type: 'mitigates',
      metadata: {
        controlId: control.id,
        riskCategory: rawCategory,
      },
    });
  }

  return edges;
}

/**
 * Emite un lote de aristas `mitigates` de forma best-effort usando el adaptador
 * inyectado (`CreateMitigatesEdgeFn`). Un error en una arista no aborta las demás.
 */
export async function emitMitigatesEdges(
  edges: ReadonlyArray<MitigatesEdgeSpec>,
  ctx: {
    tenantId: string;
    projectId: string;
    createdBy: string;
  },
  deps: {
    createEdge: CreateMitigatesEdgeFn;
    onError?: (edge: MitigatesEdgeSpec, err: unknown) => void;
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
