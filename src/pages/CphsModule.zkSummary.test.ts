// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeCphsModuleZkNodes } from './CphsModule';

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

describe('summarizeCphsModuleZkNodes', () => {
  it('groups CPHS minutes (incl. both acta-cphs and comite-paritario-acta), governance and DS 44/2024 anchors', () => {
    const nodes: RiskNode[] = [
      makeNode('m1', 'proj-1', { canonicalKind: 'acta-cphs' }),
      makeNode('m2', 'proj-1', { canonicalKind: 'comite-paritario-acta' }),
      makeNode('m3', 'proj-1', { sourceType: 'comunicado-cphs' }),
      makeNode('m4', 'proj-1', { canonicalKind: 'reporte-mensual-cphs' }),
      makeNode('g1', 'proj-1', { canonicalKind: 'comite-paritario-eleccion' }),
      makeNode('g2', 'proj-1', { canonicalKind: 'safety-learning', flowStage: 'comite-paritario-capacitacion' }),
      makeNode('d1', 'proj-1', { canonicalKind: 'norma-DS-54' }),
      makeNode('d2', 'proj-1', { canonicalKind: 'norma-DS-54-Art-1' }),
      makeNode('d3', 'proj-1', { canonicalKind: 'norma-DS-54-Art-24' }),
      makeNode('d4', 'proj-1', { canonicalKind: 'norma-Ley-16744-Art-66' }),
      makeNode('other', 'proj-1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'proj-2', { canonicalKind: 'acta-cphs' }),
    ];

    expect(summarizeCphsModuleZkNodes(nodes, 'proj-1')).toEqual({
      total: 10,
      cphsMinutes: 4,
      cphsGovernance: 2,
      ds44Anchors: 4,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeCphsModuleZkNodes([], 'proj-1').total).toBe(0);
    expect(summarizeCphsModuleZkNodes([makeNode('x', 'proj-1', {})], 'proj-1').total).toBe(0);
  });
});
