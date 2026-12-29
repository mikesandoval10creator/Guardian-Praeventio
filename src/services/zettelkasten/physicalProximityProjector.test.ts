// SPDX-License-Identifier: MIT
// PR F2-3 — Unit tests for `physicalProximityProjector.ts`.

import { describe, it, expect, vi } from 'vitest';
import {
  DEFAULT_MAX_NEIGHBORS_PER_NODE,
  MAX_GEO_NODES,
  PHYSICAL_PROXIMITY_RADIUS_M,
  emitPhysicalProximityEdges,
  extractValidGeo,
  projectPhysicalProximityEdges,
  type CreatePhysicalProximityEdgeFn,
  type PhysicalProximityNodeInput,
} from './physicalProximityProjector.js';

// Coordenadas de referencia en Santiago de Chile (meridiano -70.6693 constante).
// Con R_tierra = 6_371_000 m (src/utils/haversine.ts): 1° lat ≈ 111_194.93 m.
//   - DELTA_100M  = 0.0009° lat  ≈ 100.08 m al norte del punto base.
//   - DELTA_10KM  = 0.09°   lat  ≈ 10_007.54 m (~10 km) al norte del punto base.
const POINT_BASE = { lat: -33.4489, lng: -70.6693 };
const POINT_100M_NORTH = { lat: -33.448, lng: -70.6693 }; // ~100.08 m desde POINT_BASE
const POINT_50M_NORTH = { lat: -33.44845, lng: -70.6693 }; // ~50.04 m desde POINT_BASE
const POINT_10KM_NORTH = { lat: -33.3589, lng: -70.6693 }; // ~10 007.54 m desde POINT_BASE

describe('extractValidGeo (PR F2-3)', () => {
  it('accepts finite WGS-84 coordinates and rejects null, NaN, Infinity, and out-of-range values', () => {
    expect(extractValidGeo({ geo: POINT_BASE })).toEqual(POINT_BASE);
    expect(extractValidGeo({ geo: null })).toBeNull();
    expect(extractValidGeo({})).toBeNull();
    expect(extractValidGeo(null)).toBeNull();
    expect(extractValidGeo({ geo: { lat: Number.NaN, lng: -70.6693 } })).toBeNull();
    expect(extractValidGeo({ geo: { lat: -33.4489, lng: Number.POSITIVE_INFINITY } })).toBeNull();
    expect(extractValidGeo({ geo: { lat: -33.4489, lng: Number.NEGATIVE_INFINITY } })).toBeNull();
    expect(extractValidGeo({ geo: { lat: 95, lng: -70.6693 } })).toBeNull();
    expect(extractValidGeo({ geo: { lat: -33.4489, lng: 200 } })).toBeNull();
  });
});

describe('projectPhysicalProximityEdges (PR F2-3)', () => {
  it('emits 1 physical_proximity edge for two nodes ~100 m apart under default radius (150 m)', () => {
    expect(PHYSICAL_PROXIMITY_RADIUS_M).toBe(150);

    const nodes: PhysicalProximityNodeInput[] = [
      { id: 'extintor-1', metadata: { geo: POINT_BASE } },
      { id: 'riesgo-incendio-1', metadata: { geo: POINT_100M_NORTH } },
    ];

    const edges = projectPhysicalProximityEdges(nodes);
    expect(edges).toHaveLength(1);
    expect(edges[0]?.fromNodeId).toBe('extintor-1');
    expect(edges[0]?.toNodeId).toBe('riesgo-incendio-1');
    expect(edges[0]?.type).toBe('physical_proximity');
    expect(edges[0]?.metadata?.radiusMeters).toBe(150);
    const dist = edges[0]?.metadata?.distanceMeters;
    expect(typeof dist).toBe('number');
    expect(dist as number).toBeGreaterThan(99);
    expect(dist as number).toBeLessThan(102);
  });

  it('emits 0 edges for two nodes ~10 km apart when radius is 5 km', () => {
    const nodes: PhysicalProximityNodeInput[] = [
      { id: 'faena-sur', metadata: { geo: POINT_BASE } },
      { id: 'faena-norte', metadata: { geo: POINT_10KM_NORTH } },
    ];

    const edges = projectPhysicalProximityEdges(nodes, { radiusMeters: 5_000 });
    expect(edges).toEqual([]);
  });

  it('skips nodes with geo null, NaN, or Infinity', () => {
    const nodes: PhysicalProximityNodeInput[] = [
      { id: 'valid-a', metadata: { geo: POINT_BASE } },
      { id: 'null-geo', metadata: { geo: null } },
      { id: 'missing-geo', metadata: {} },
      { id: 'nan-lat', metadata: { geo: { lat: Number.NaN, lng: -70.6693 } } },
      { id: 'inf-lng', metadata: { geo: { lat: -33.4489, lng: Number.POSITIVE_INFINITY } } },
    ];

    expect(projectPhysicalProximityEdges(nodes)).toEqual([]);
  });

  it('emits a single undirected pair without duplicating (a,b) and (b,a) and stays deterministic', () => {
    const inputA: PhysicalProximityNodeInput[] = [
      { id: 'node-c', metadata: { geo: POINT_100M_NORTH } },
      { id: 'node-a', metadata: { geo: POINT_BASE } },
      { id: 'node-b', metadata: { geo: POINT_50M_NORTH } },
      // Duplicate nodeId should be ignored (no self-loop)
      { id: 'node-a', metadata: { geo: POINT_BASE } },
    ];

    const inputB: PhysicalProximityNodeInput[] = [
      { id: 'node-b', metadata: { geo: POINT_50M_NORTH } },
      { id: 'node-c', metadata: { geo: POINT_100M_NORTH } },
      { id: 'node-a', metadata: { geo: POINT_BASE } },
    ];

    const edgesA = projectPhysicalProximityEdges(inputA);
    const edgesB = projectPhysicalProximityEdges(inputB);

    expect(edgesA).toEqual(edgesB);
    expect(edgesA.map((e) => `${e.fromNodeId}->${e.toNodeId}`)).toEqual([
      'node-a->node-b',
      'node-a->node-c',
      'node-b->node-c',
    ]);
  });

  it('enforces MAX_GEO_NODES scale guard without partial truncation', () => {
    expect(MAX_GEO_NODES).toBe(500);
    const onScaleLimitExceeded = vi.fn();

    const nodes: PhysicalProximityNodeInput[] = [
      { id: 'n1', metadata: { geo: POINT_BASE } },
      { id: 'n2', metadata: { geo: POINT_50M_NORTH } },
      { id: 'n3', metadata: { geo: POINT_100M_NORTH } },
      { id: 'n4', metadata: { geo: POINT_BASE } },
    ];

    const edges = projectPhysicalProximityEdges(nodes, {
      maxGeoNodes: 3,
      onScaleLimitExceeded,
    });

    expect(edges).toEqual([]);
    expect(onScaleLimitExceeded).toHaveBeenCalledWith(4, 3);
  });

  it('retains only k nearest neighbors per node (PR 7-A k-NN guard)', () => {
    expect(DEFAULT_MAX_NEIGHBORS_PER_NODE).toBe(8);
    // 4 nodos en línea: n0 (0 m), n1 (~20 m), n2 (~50 m), n3 (~100 m)
    const nodes: PhysicalProximityNodeInput[] = [
      { id: 'n0', metadata: { geo: POINT_BASE } },
      { id: 'n1', metadata: { geo: { lat: -33.44872, lng: -70.6693 } } },
      { id: 'n2', metadata: { geo: POINT_50M_NORTH } },
      { id: 'n3', metadata: { geo: POINT_100M_NORTH } },
    ];

    const edges = projectPhysicalProximityEdges(nodes, { maxNeighborsPerNode: 1 });
    // n0<->n1 (~20 m), n2->n1 (~30 m), n3->n2 (~50 m) => 3 aristas en vez de 6
    expect(edges.map((e) => `${e.fromNodeId}->${e.toNodeId}`)).toEqual([
      'n0->n1',
      'n1->n2',
      'n2->n3',
    ]);
  });

  it('caps total edges at maxEdges and notifies onEdgesCapped (PR 7-A)', () => {
    const onEdgesCapped = vi.fn();
    const nodes: PhysicalProximityNodeInput[] = [
      { id: 'n1', metadata: { geo: POINT_BASE } },
      { id: 'n2', metadata: { geo: POINT_BASE } },
      { id: 'n3', metadata: { geo: POINT_BASE } },
      { id: 'n4', metadata: { geo: POINT_BASE } },
    ];

    const edges = projectPhysicalProximityEdges(nodes, {
      maxEdges: 2,
      onEdgesCapped,
    });

    expect(edges).toHaveLength(2);
    expect(onEdgesCapped).toHaveBeenCalledWith(6, 2);
  });
});

describe('emitPhysicalProximityEdges (best-effort DI runner)', () => {
  it('emits via injected createEdge and isolates per-edge failures without throwing', async () => {
    const calls: string[] = [];
    const onError = vi.fn();
    const createEdge: CreatePhysicalProximityEdgeFn = async (input) => {
      calls.push(`${input.fromNodeId}->${input.toNodeId}:${input.type}`);
      if (input.fromNodeId === 'node-fail') {
        throw new Error('transient store failure');
      }
    };

    const result = await emitPhysicalProximityEdges(
      [
        { fromNodeId: 'node-fail', toNodeId: 'node-b', type: 'physical_proximity' },
        { fromNodeId: 'node-a', toNodeId: 'node-b', type: 'physical_proximity' },
      ],
      { tenantId: 't-1', projectId: 'p-1', createdBy: 'u-1' },
      { createEdge, onError },
    );

    expect(result).toEqual({ emitted: 1, failed: 1 });
    expect(calls).toEqual([
      'node-fail->node-b:physical_proximity',
      'node-a->node-b:physical_proximity',
    ]);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
