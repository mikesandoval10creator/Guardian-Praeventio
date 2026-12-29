// SPDX-License-Identifier: MIT
// PR F2-3 — Pure projector for `NODE_A --physical_proximity--> NODE_B` Zettelkasten edges
// over nodes with valid `metadata.geo` ({ lat, lng }) using `haversineMeters`.
//
// Contrato del radio (`edges.ts:52`): "radio decidido por el productor".
// - `PHYSICAL_PROXIMITY_RADIUS_M = 150`: radio operacional por defecto en faena (150 m)
//   para enlazar controles físicos (extintores, DEA, hidrantes, señalética) con peligros
//   o activos adyacentes dentro del mismo frente de trabajo. Configurable por `options`.
// - `MAX_GEO_NODES = 500`: guarda de escala explícita para el bucle O(N²/2) (500 nodos =>
//   124.750 pares). Si se supera, NO trunca a medias (evita falsos negativos parciales):
//   registra un warning y retorna `[]`.
//
// Determinístico, sin Firestore ni LLM. Mismo patrón DI que F2-1 / F2-2 / F2-4.

import type { EdgeType } from './edges.js';
import {
  capEdgesPerEmission,
  MAX_EDGES_PER_EMISSION,
} from './writeGuards.js';
import { haversineMeters, type LatLng } from '../../utils/haversine.js';
import { logger } from '../../utils/logger.js';

/**
 * Radio de cercanía física por defecto (en metros) decidido por el productor (`edges.ts:52`).
 * 150 m cubre el frente operacional inmediato en faena (extintores, DEA, zonas críticas y
 * peligros adyacentes) sin acoplar sectores lejanos del proyecto.
 */
export const PHYSICAL_PROXIMITY_RADIUS_M = 150;

/**
 * Tope explícito de nodos con `metadata.geo` válido para evitar explosión cuadrática O(N²/2).
 * Si la entrada supera este tope, no se trunca parcialmente: se loguea y se omite la proyección.
 */
export const MAX_GEO_NODES = 500;

/** PR 7-A — Tope k-NN de vecinos más cercanos retenidos por nodo dentro del radio. */
export const DEFAULT_MAX_NEIGHBORS_PER_NODE = 8;

export interface PhysicalProximityNodeInput {
  id: string;
  metadata?: Readonly<Record<string, unknown>> | null;
}

export interface ProjectPhysicalProximityOptions {
  /** Radio en metros. Por defecto `PHYSICAL_PROXIMITY_RADIUS_M` (150 m). */
  radiusMeters?: number;
  /** Tope de nodos geo válidos antes de activar la guarda de escala. Por defecto `MAX_GEO_NODES`. */
  maxGeoNodes?: number;
  /** PR 7-A — Máximo de vecinos k-NN más cercanos por nodo. Por defecto `DEFAULT_MAX_NEIGHBORS_PER_NODE` (8). */
  maxNeighborsPerNode?: number;
  /** PR 7-A — Techo duro de aristas por proyección. Por defecto `MAX_EDGES_PER_EMISSION` (50). */
  maxEdges?: number;
  /** Hook opcional para observar la activación de la guarda de escala sin acoplarse al logger. */
  onScaleLimitExceeded?: (validGeoNodeCount: number, maxGeoNodes: number) => void;
  /** Hook opcional para observar cuando el tope `maxEdges` recorta aristas. */
  onEdgesCapped?: (totalEdges: number, maxEdges: number) => void;
}

export interface PhysicalProximityEdgeSpec {
  fromNodeId: string;
  toNodeId: string;
  type: Extract<EdgeType, 'physical_proximity'>;
  metadata?: Record<string, string | number | boolean | null>;
}

export type CreatePhysicalProximityEdgeFn = (
  input: PhysicalProximityEdgeSpec & {
    tenantId: string;
    createdBy: string;
    projectId?: string;
  },
) => Promise<void>;

/**
 * Extrae coordenadas WGS-84 válidas `{ lat, lng }` desde `metadata.geo`.
 * Rechaza `null`, tipos no numéricos, `NaN`, `±Infinity` y coordenadas fuera de rango.
 */
export function extractValidGeo(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): LatLng | null {
  if (!metadata) return null;
  const rawGeo = metadata.geo;
  if (typeof rawGeo !== 'object' || rawGeo === null || Array.isArray(rawGeo)) {
    return null;
  }

  const geoRecord = rawGeo as Readonly<Record<string, unknown>>;
  const lat = geoRecord.lat;
  const lng = geoRecord.lng;
  if (typeof lat !== 'number' || typeof lng !== 'number') return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;

  return { lat, lng };
}

interface IndexedGeoNode {
  nodeId: string;
  geo: LatLng;
}

/**
 * Proyecta aristas `physical_proximity` entre pares `{a, b}` de nodos con `metadata.geo`
 * válido cuya distancia Haversine sea `<= radiusMeters`.
 *
 * Reglas:
 * - Usa `haversineMeters` de `src/utils/haversine.ts` (no reimplementa Haversine).
 * - Nodos sin `metadata.geo` válido (`null`, `NaN`, `Infinity`, fuera de rango) se saltean.
 * - Emite UNA arista por par `{a, b}` con `fromNodeId < toNodeId` (sin duplicar `b -> a`;
 *   el inverso `physical_proximity_of` vive en `EDGE_INVERSES`).
 * - Determinista: ordenado por `(fromNodeId, toNodeId)`.
 * - Guarda de escala: si los nodos con geo válido superan `maxGeoNodes`, loguea warning y
 *   retorna `[]` (no trunca a mitad).
 */
export function projectPhysicalProximityEdges(
  nodes: ReadonlyArray<PhysicalProximityNodeInput>,
  options: ProjectPhysicalProximityOptions = {},
): PhysicalProximityEdgeSpec[] {
  const radiusMeters = options.radiusMeters ?? PHYSICAL_PROXIMITY_RADIUS_M;
  if (!Number.isFinite(radiusMeters) || radiusMeters < 0) return [];

  const maxGeoNodes = options.maxGeoNodes ?? MAX_GEO_NODES;
  if (!Number.isFinite(maxGeoNodes) || maxGeoNodes < 2) return [];

  const maxNeighborsPerNode = options.maxNeighborsPerNode ?? DEFAULT_MAX_NEIGHBORS_PER_NODE;
  if (!Number.isFinite(maxNeighborsPerNode) || maxNeighborsPerNode < 1) return [];
  const k = Math.floor(maxNeighborsPerNode);

  const maxEdges = options.maxEdges ?? MAX_EDGES_PER_EMISSION;
  if (!Number.isFinite(maxEdges) || maxEdges < 1) return [];

  const deduped = new Map<string, IndexedGeoNode>();
  for (const node of nodes) {
    const nodeId = typeof node.id === 'string' ? node.id.trim() : '';
    if (!nodeId || deduped.has(nodeId)) continue;

    const geo = extractValidGeo(node.metadata);
    if (!geo) continue;

    deduped.set(nodeId, { nodeId, geo });
  }

  if (deduped.size > maxGeoNodes) {
    logger.warn?.('physicalProximity.scaleLimitExceeded', {
      validGeoNodeCount: deduped.size,
      maxGeoNodes,
    });
    options.onScaleLimitExceeded?.(deduped.size, maxGeoNodes);
    return [];
  }

  if (deduped.size < 2) return [];

  // Ordenar por nodeId garantiza salida determinista; k-NN retiene solo los
  // `k` vecinos más cercanos por nodo dentro del radio y luego se deduplican
  // pares no dirigidos con `fromNodeId < toNodeId`.
  const sorted = [...deduped.values()].sort((a, b) => a.nodeId.localeCompare(b.nodeId));
  const selectedPairs = new Map<string, PhysicalProximityEdgeSpec>();

  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i];
    if (!a) continue;
    const candidates: Array<{ nodeId: string; distanceMeters: number }> = [];
    for (let j = 0; j < sorted.length; j++) {
      if (i === j) continue;
      const b = sorted[j];
      if (!b) continue;

      const distanceMeters = haversineMeters(a.geo, b.geo);
      if (!Number.isFinite(distanceMeters) || distanceMeters > radiusMeters) continue;
      candidates.push({ nodeId: b.nodeId, distanceMeters });
    }
    candidates.sort(
      (x, y) => x.distanceMeters - y.distanceMeters || x.nodeId.localeCompare(y.nodeId),
    );
    for (const neighbor of candidates.slice(0, k)) {
      const [fromNodeId, toNodeId] =
        a.nodeId.localeCompare(neighbor.nodeId) < 0
          ? [a.nodeId, neighbor.nodeId]
          : [neighbor.nodeId, a.nodeId];
      const key = `${fromNodeId}|${toNodeId}`;
      if (!selectedPairs.has(key)) {
        selectedPairs.set(key, {
          fromNodeId,
          toNodeId,
          type: 'physical_proximity',
          metadata: {
            distanceMeters: Math.round(neighbor.distanceMeters * 100) / 100,
            radiusMeters,
          },
        });
      }
    }
  }

  const orderedEdges = [...selectedPairs.values()].sort(
    (x, y) =>
      x.fromNodeId.localeCompare(y.fromNodeId) || x.toNodeId.localeCompare(y.toNodeId),
  );
  const cappedResult = capEdgesPerEmission(orderedEdges, maxEdges);
  if (cappedResult.capped) {
    logger.warn?.('physicalProximity.edgesCapped', {
      totalEdges: orderedEdges.length,
      maxEdges,
      droppedCount: cappedResult.droppedCount,
    });
    options.onEdgesCapped?.(orderedEdges.length, maxEdges);
  }
  return cappedResult.edges;
}

/**
 * Emite un lote de aristas `physical_proximity` de forma best-effort usando el adaptador
 * inyectado (`CreatePhysicalProximityEdgeFn`). Un error en una arista no aborta las demás.
 */
export async function emitPhysicalProximityEdges(
  edges: ReadonlyArray<PhysicalProximityEdgeSpec>,
  ctx: {
    tenantId: string;
    projectId: string;
    createdBy: string;
  },
  deps: {
    createEdge: CreatePhysicalProximityEdgeFn;
    onError?: (edge: PhysicalProximityEdgeSpec, err: unknown) => void;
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
