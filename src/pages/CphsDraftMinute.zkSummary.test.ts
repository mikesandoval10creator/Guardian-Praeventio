// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeCphsDraftZkNodes } from './CphsDraftMinute';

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
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeCphsDraftZkNodes', () => {
  it('groups CPHS minutes (including comite-paritario-acta alias), DS 44 anchors and inputs', () => {
    const nodes: RiskNode[] = [
      makeNode('m1', 'p1', { canonicalKind: 'acta-cphs' }),
      makeNode('m2', 'p1', { canonicalKind: 'comite-paritario-acta' }),
      makeNode('m3', 'p1', { sourceType: 'comunicado-cphs' }),
      makeNode('m4', 'p1', { canonicalKind: 'reporte-mensual-cphs' }),
      makeNode('m5', 'p1', { canonicalKind: 'comite-paritario-eleccion' }),
      makeNode('m6', 'p1', { canonicalKind: 'comite-paritario-capacitacion' }),
      makeNode('g1', 'p1', { canonicalKind: 'norma-DS-54' }),
      makeNode('g2', 'p1', { canonicalKind: 'norma-DS-54-Art-1' }),
      makeNode('g3', 'p1', { canonicalKind: 'norma-DS-54-Art-24' }),
      makeNode('g4', 'p1', { canonicalKind: 'norma-Ley-16744-Art-66' }),
      makeNode('e1', 'p1', { canonicalKind: 'incident-reported' }),
      makeNode('e2', 'p1', { canonicalKind: 'safety-learning', flowStage: 'iper-finding' }),
      makeNode('e3', 'p1', { canonicalKind: 'audit-finding' }),
      makeNode('e4', 'p1', { canonicalKind: 'annual-sgi-review' }),
      makeNode('other', 'p1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'acta-cphs' }),
    ];

    expect(summarizeCphsDraftZkNodes(nodes, 'p1')).toEqual({
      total: 14,
      cphsMinutes: 6,
      ds44Anchors: 4,
      operationalInputs: 4,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeCphsDraftZkNodes([], 'p1').total).toBe(0);
    expect(summarizeCphsDraftZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
