// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeAnnualReviewZkNodes } from './AnnualReview';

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

describe('summarizeAnnualReviewZkNodes', () => {
  it('groups SGI standards, legal anchors (incl. norma-OHSAS-18001/norma-art) and review artifacts', () => {
    const nodes: RiskNode[] = [
      makeNode('s1', 'p1', { canonicalKind: 'norma-ISO-45001' }),
      makeNode('s2', 'p1', { canonicalKind: 'norma-OHSAS-18001' }),
      makeNode('s3', 'p1', { canonicalKind: 'norma-ISO-45001-Cap-6' }),
      makeNode('s4', 'p1', { canonicalKind: 'norma-ISO-45001-Cap-8' }),
      makeNode('s5', 'p1', { canonicalKind: 'norma-ISO-45001-Cap-10' }),
      makeNode('s6', 'p1', { sourceType: 'certificacion-iso-45001' }),
      makeNode('s7', 'p1', { canonicalKind: 'certificacion-ohsas-18001' }),
      makeNode('l1', 'p1', { canonicalKind: 'norma-art' }),
      makeNode('l2', 'p1', { canonicalKind: 'norma-Ley-16744' }),
      makeNode('l3', 'p1', { canonicalKind: 'norma-DS-76' }),
      makeNode('l4', 'p1', { canonicalKind: 'norma-DS-40' }),
      makeNode('l5', 'p1', { canonicalKind: 'norma-DS-54' }),
      makeNode('a1', 'p1', { canonicalKind: 'annual-sgi-review' }),
      makeNode('a2', 'p1', { canonicalKind: 'audit-chain-verified' }),
      makeNode('a3', 'p1', { canonicalKind: 'auditoria-interna' }),
      makeNode('a4', 'p1', { canonicalKind: 'auditoria-externa' }),
      makeNode('a5', 'p1', { canonicalKind: 'safety-learning', flowStage: 'reporte-anual-superintendencia' }),
      makeNode('other', 'p1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'annual-sgi-review' }),
    ];

    expect(summarizeAnnualReviewZkNodes(nodes, 'p1')).toEqual({
      total: 17,
      sgiStandards: 7,
      legalAnchors: 5,
      reviewArtifacts: 5,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeAnnualReviewZkNodes([], 'p1').total).toBe(0);
    expect(summarizeAnnualReviewZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
