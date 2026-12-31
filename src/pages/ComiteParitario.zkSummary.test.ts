// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeComiteParitarioZkNodes } from './ComiteParitario';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.DOCUMENT,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeComiteParitarioZkNodes', () => {
  it('groups CPHS acts (incl. comite-paritario-acta alias), DS 44/2024 anchors and SGI inputs', () => {
    const nodes: RiskNode[] = [
      makeNode('c1', 'proj-1', { canonicalKind: 'acta-cphs' }),
      makeNode('c2', 'proj-1', { canonicalKind: 'comite-paritario-acta' }),
      makeNode('c3', 'proj-1', { sourceType: 'comunicado-cphs' }),
      makeNode('c4', 'proj-1', { canonicalKind: 'reporte-mensual-cphs' }),
      makeNode('c5', 'proj-1', { canonicalKind: 'comite-paritario-eleccion' }),
      makeNode('c6', 'proj-1', { canonicalKind: 'safety-learning', flowStage: 'comite-paritario-capacitacion' }),
      makeNode('g1', 'proj-1', { canonicalKind: 'norma-DS-54' }),
      makeNode('g2', 'proj-1', { canonicalKind: 'norma-DS-54-Art-1' }),
      makeNode('g3', 'proj-1', { canonicalKind: 'norma-DS-54-Art-24' }),
      makeNode('g4', 'proj-1', { canonicalKind: 'norma-Ley-16744-Art-66' }),
      makeNode('i1', 'proj-1', { canonicalKind: 'incident-reported' }),
      makeNode('i2', 'proj-1', { canonicalKind: 'investigacion-causa-raiz' }),
      makeNode('i3', 'proj-1', { canonicalKind: 'plan-accion-correctivo' }),
      makeNode('i4', 'proj-1', { canonicalKind: 'audit-finding' }),
      makeNode('i5', 'proj-1', { canonicalKind: 'annual-sgi-review' }),
      makeNode('other', 'proj-1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'proj-2', { canonicalKind: 'acta-cphs' }),
    ];

    expect(summarizeComiteParitarioZkNodes(nodes, 'proj-1')).toEqual({
      total: 15,
      cphsActs: 6,
      ds44Anchors: 4,
      sgiInputs: 5,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeComiteParitarioZkNodes([], 'proj-1').total).toBe(0);
    expect(summarizeComiteParitarioZkNodes([makeNode('x', 'proj-1', {})], 'proj-1').total).toBe(0);
  });
});
