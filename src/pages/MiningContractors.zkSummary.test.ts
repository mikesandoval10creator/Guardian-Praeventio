// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeMiningContractorsZkNodes } from './MiningContractors';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.CONTRACTOR,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeMiningContractorsZkNodes', () => {
  it('groups DS 76 norms, credentials/inductions and permits scoped to projectId', () => {
    const nodes: RiskNode[] = [
      makeNode('n1', 'p1', { canonicalKind: 'norma-DS-76' }),
      makeNode('n2', 'p1', { sourceType: 'norma-DS-76-Art-3' }),
      makeNode('n3', 'p1', { canonicalKind: 'norma-DS-76-Art-7' }),
      makeNode('n4', 'p1', { canonicalKind: 'norma-DS-132' }),
      makeNode('c1', 'p1', { canonicalKind: 'subcontractor-credential' }),
      makeNode('c2', 'p1', { canonicalKind: 'safety-learning', flowStage: 'visitor-induction' }),
      makeNode('c3', 'p1', { canonicalKind: 'worker-altitude-clearance' }),
      makeNode('p1', 'p1', { canonicalKind: 'permit-issued' }),
      makeNode('p2', 'p1', { canonicalKind: 'permit-expired' }),
      makeNode('p3', 'p1', { canonicalKind: 'permit-revoked' }),
      makeNode('other', 'p1', { canonicalKind: 'fire-event' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'norma-DS-76' }),
    ];

    expect(summarizeMiningContractorsZkNodes(nodes, 'p1')).toEqual({
      total: 10,
      ds76Norms: 4,
      credentialsAndInductions: 3,
      permits: 3,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeMiningContractorsZkNodes([], 'p1').total).toBe(0);
    expect(summarizeMiningContractorsZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
