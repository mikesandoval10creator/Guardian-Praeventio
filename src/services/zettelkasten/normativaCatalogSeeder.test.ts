// SPDX-License-Identifier: MIT
import { describe, expect, it, vi } from 'vitest';
import {
  ACTIVE_OHS_NORMATIVA_NODES,
  NORMATIVA_SEED_CHUNK_SIZE,
  OBSOLETE_OR_PLACEHOLDER_NORMATIVE_IDS,
  buildNormativaSeedEntries,
  seedNormativaCatalogToProject,
} from './normativaCatalogSeeder.js';
import type { InstanceOfEdgeSpec } from './instanceOfProjector.js';

describe('normativaCatalogSeeder (PR F8-1)', () => {
  it('excludes only norma-OHSAS-18001 and norma-art leaving 78 active norms', () => {
    expect(OBSOLETE_OR_PLACEHOLDER_NORMATIVE_IDS).toEqual(
      new Set(['norma-OHSAS-18001', 'norma-art']),
    );
    expect(ACTIVE_OHS_NORMATIVA_NODES).toHaveLength(78);
    const ids = new Set(ACTIVE_OHS_NORMATIVA_NODES.map((n) => n.id));
    expect(ids.has('norma-OHSAS-18001')).toBe(false);
    expect(ids.has('norma-art')).toBe(false);
    expect(ids.has('norma-DS-594')).toBe(true);
    expect(ids.has('norma-DS-594-Art-65')).toBe(true);
  });

  it('seeds 78 nodes in chunks of 25 and emits 51 remapped instance_of edges', async () => {
    const chunkSizes: number[] = [];
    const writeNodes = vi.fn(async (nodes: ReadonlyArray<{ type: string }>) => {
      chunkSizes.push(nodes.length);
      return {
        ok: true,
        ids: nodes.map((n) => `zk-${n.type}`),
      };
    });
    const emittedEdges: Array<InstanceOfEdgeSpec & { tenantId: string; projectId?: string; createdBy: string }> = [];
    const createEdge = vi.fn(async (input: InstanceOfEdgeSpec & { tenantId: string; projectId?: string; createdBy: string }) => {
      emittedEdges.push(input);
    });

    const result = await seedNormativaCatalogToProject(
      { projectId: 'proj-1', tenantId: 'tenant-1', createdBy: 'admin-1' },
      { writeNodes, createEdge },
    );

    expect(NORMATIVA_SEED_CHUNK_SIZE).toBe(25);
    expect(chunkSizes).toEqual([25, 25, 25, 3]);
    expect(result).toEqual({ nodesWritten: 78, edgesEmitted: 51, edgesFailed: 0 });
    expect(emittedEdges).toHaveLength(51);
    for (const edge of emittedEdges) {
      expect(edge.type).toBe('instance_of');
      expect(edge.fromNodeId.startsWith('zk-norma-')).toBe(true);
      expect(edge.toNodeId.startsWith('zk-norma-')).toBe(true);
      expect(edge.fromNodeId).not.toBe(edge.toNodeId);
      expect(edge.tenantId).toBe('tenant-1');
      expect(edge.projectId).toBe('proj-1');
      expect(edge.createdBy).toBe('admin-1');
    }
    const ds594Art65 = emittedEdges.find((e) => e.fromNodeId === 'zk-norma-DS-594-Art-65');
    expect(ds594Art65?.toNodeId).toBe('zk-norma-DS-594');
  });

  it('isolates per-edge failures (best-effort) without aborting remaining edges', async () => {
    let call = 0;
    const writeNodes = vi.fn(async (nodes: ReadonlyArray<{ type: string }>) => ({
      ok: true,
      ids: nodes.map((n) => `id-${n.type}`),
    }));
    const onEdgeError = vi.fn();
    const createEdge = vi.fn(async () => {
      call += 1;
      if (call === 7) throw new Error('edge_write_failed');
    });

    const result = await seedNormativaCatalogToProject(
      { projectId: 'proj-1', tenantId: 'tenant-1', createdBy: 'admin-1' },
      { writeNodes, createEdge, onEdgeError },
    );

    expect(result).toEqual({ nodesWritten: 78, edgesEmitted: 50, edgesFailed: 1 });
    expect(onEdgeError).toHaveBeenCalledTimes(1);
  });

  it('writes all 78 nodes and skips edges when tenantId is absent', async () => {
    const entries = buildNormativaSeedEntries('proj-no-tenant');
    expect(entries).toHaveLength(78);
    expect(entries[0]?.payload.connections).toEqual(['proj-no-tenant']);

    const writeNodes = vi.fn(async (nodes: ReadonlyArray<{ type: string }>) => ({
      ok: true,
      ids: nodes.map((n) => `id-${n.type}`),
    }));
    const createEdge = vi.fn(async () => {});

    const result = await seedNormativaCatalogToProject(
      { projectId: 'proj-no-tenant', createdBy: 'admin-1' },
      { writeNodes, createEdge },
    );

    expect(result).toEqual({ nodesWritten: 78, edgesEmitted: 0, edgesFailed: 0 });
    expect(createEdge).not.toHaveBeenCalled();
  });
});
