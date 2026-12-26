// SPDX-License-Identifier: MIT
// PR F2-2 — Unit tests for `instanceOfProjector.ts` and OHS normativa parent mapping.

import { describe, it, expect, vi } from 'vitest';
import {
  OHS_NORMATIVA_ARTICLES,
  OHS_NORMATIVA_ARTICLES_WITH_PARENT,
  OHS_NORMATIVA_TRUNKS,
} from './families/ohsNormativaNodeRegistry.js';
import {
  emitInstanceOfEdges,
  projectCatalogNormativaInstanceOfEdges,
  projectInstanceOfEdges,
  type CreateInstanceOfEdgeFn,
} from './instanceOfProjector.js';

describe('projectCatalogNormativaInstanceOfEdges (PR F2-2)', () => {
  it('has unambiguous trunk sources (26 trunks, 54 articles) and matches OHS_NORMATIVA_ARTICLES_WITH_PARENT', () => {
    expect(OHS_NORMATIVA_TRUNKS).toHaveLength(26);
    expect(OHS_NORMATIVA_ARTICLES).toHaveLength(54);

    const uniqueTrunkSources = new Set(OHS_NORMATIVA_TRUNKS.map((t) => t.source));
    expect(uniqueTrunkSources.size).toBe(OHS_NORMATIVA_TRUNKS.length);

    // 54 artículos - 3 SUSESO sin trunk = 51 aristas instance_of
    expect(OHS_NORMATIVA_ARTICLES_WITH_PARENT).toHaveLength(51);

    const edges = projectCatalogNormativaInstanceOfEdges();
    expect(edges).toHaveLength(OHS_NORMATIVA_ARTICLES_WITH_PARENT.length);
    expect(edges).toHaveLength(51);
    expect(edges.every((e) => e.type === 'instance_of')).toBe(true);
  });

  it('links specific articles to their canonical legal trunk (edges.ts:50 example)', () => {
    const edges = projectCatalogNormativaInstanceOfEdges();
    expect(edges).toContainEqual({
      fromNodeId: 'norma-DS-594-Art-65',
      toNodeId: 'norma-DS-594',
      type: 'instance_of',
      metadata: { source: 'DS-594' },
    });
    expect(edges).toContainEqual({
      fromNodeId: 'norma-resolucion-1500-Art-5',
      toNodeId: 'norma-resolucion-1500-SERNAGEOMIN',
      type: 'instance_of',
      metadata: { source: 'SERNAGEOMIN' },
    });
  });

  it('does NOT emit instance_of edges for the 3 SUSESO nodes (no SUSESO trunk)', () => {
    const edges = projectCatalogNormativaInstanceOfEdges();
    const emittedFrom = new Set(edges.map((e) => e.fromNodeId));

    expect(emittedFrom.has('norma-SUSESO-Circular-3241')).toBe(false);
    expect(emittedFrom.has('norma-SUSESO-Circular-3596')).toBe(false);
    expect(emittedFrom.has('norma-SUSESO-Protocolo-PLANESI')).toBe(false);
  });
});

describe('projectInstanceOfEdges (edge cases)', () => {
  it('deduplicates repeated (article, trunk) pairs, skips self-loops, and skips ambiguous sources', () => {
    const trunks = [
      { id: 'norma-DS-594', source: 'DS-594' },
      { id: 'norma-DUP-1', source: 'DUP' },
      { id: 'norma-DUP-2', source: 'DUP' },
    ];
    const articles = [
      { id: 'norma-DS-594-Art-3', source: 'DS-594' },
      { id: 'norma-DS-594-Art-3', source: 'DS-594' }, // duplicado
      { id: 'norma-DS-594', source: 'DS-594' }, // self-loop
      { id: 'norma-DUP-Art-1', source: 'DUP' }, // source ambiguo (>1 trunk)
      { id: 'norma-ORPHAN-Art-1', source: 'NO-TRUNK' }, // sin trunk
      { id: '   ', source: 'DS-594' }, // id vacio
    ];

    const edges = projectInstanceOfEdges(articles, trunks);
    expect(edges).toEqual([
      {
        fromNodeId: 'norma-DS-594-Art-3',
        toNodeId: 'norma-DS-594',
        type: 'instance_of',
        metadata: { source: 'DS-594' },
      },
    ]);
  });
});

describe('emitInstanceOfEdges (best-effort DI runner)', () => {
  it('emits via injected createEdge and isolates per-edge failures without throwing', async () => {
    const calls: string[] = [];
    const onError = vi.fn();
    const createEdge: CreateInstanceOfEdgeFn = async (input) => {
      calls.push(`${input.fromNodeId}->${input.toNodeId}:${input.type}`);
      if (input.fromNodeId === 'norma-FAIL') {
        throw new Error('transient store error');
      }
    };

    const result = await emitInstanceOfEdges(
      [
        { fromNodeId: 'norma-FAIL', toNodeId: 'norma-DS-594', type: 'instance_of' },
        { fromNodeId: 'norma-DS-594-Art-65', toNodeId: 'norma-DS-594', type: 'instance_of' },
      ],
      { tenantId: 't-1', projectId: 'p-1', createdBy: 'u-1' },
      { createEdge, onError },
    );

    expect(result).toEqual({ emitted: 1, failed: 1 });
    expect(calls).toEqual([
      'norma-FAIL->norma-DS-594:instance_of',
      'norma-DS-594-Art-65->norma-DS-594:instance_of',
    ]);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
