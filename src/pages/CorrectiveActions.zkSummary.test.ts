// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeCorrectiveActionsZkNodes } from './CorrectiveActions';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.TASK,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeCorrectiveActionsZkNodes', () => {
  it('groups CAPA plans, findings and investigations (incl. investigation-opened alias, flowStage and sourceType)', () => {
    const nodes: RiskNode[] = [
      makeNode('a1', 'p1', { canonicalKind: 'plan-accion-correctivo' }),
      makeNode('a2', 'p1', { canonicalKind: 'plan-accion-preventivo' }),
      makeNode('a3', 'p1', { sourceType: 'verificacion-eficacia-accion' }),
      makeNode('a4', 'p1', { canonicalKind: 'iper-corrective-action-overdue' }),
      makeNode('f1', 'p1', { canonicalKind: 'iper-finding' }),
      makeNode('f2', 'p1', { canonicalKind: 'iper-finding-closed' }),
      makeNode('f3', 'p1', { canonicalKind: 'audit-finding' }),
      makeNode('f4', 'p1', { canonicalKind: 'audit-non-conformity' }),
      makeNode('f5', 'p1', { canonicalKind: 'audit-observation' }),
      makeNode('i1', 'p1', { canonicalKind: 'investigacion-causa-raiz' }),
      makeNode('i2', 'p1', { canonicalKind: 'root-cause-identified' }),
      makeNode('i3', 'p1', { canonicalKind: 'investigation-opened' }),
      makeNode('i4', 'p1', { canonicalKind: 'safety-learning', flowStage: 'incident-investigation-closed' }),
      makeNode('other', 'p1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'plan-accion-correctivo' }),
    ];

    expect(summarizeCorrectiveActionsZkNodes(nodes, 'p1')).toEqual({
      total: 13,
      capaPlans: 4,
      findings: 5,
      investigations: 4,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeCorrectiveActionsZkNodes([], 'p1').total).toBe(0);
    expect(summarizeCorrectiveActionsZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
