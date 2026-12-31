// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeLegalCalendarZkNodes } from './LegalCalendar';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.AUDIT,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeLegalCalendarZkNodes', () => {
  it('groups legal audit, expiry and training obligation signals scoped to projectId', () => {
    const nodes: RiskNode[] = [
      makeNode('a1', 'p1', { canonicalKind: 'annual-sgi-review' }),
      makeNode('a2', 'p1', { canonicalKind: 'audit-chain-verified' }),
      makeNode('a3', 'p1', { sourceType: 'auditoria-interna' }),
      makeNode('a4', 'p1', { canonicalKind: 'auditoria-externa' }),
      makeNode('a5', 'p1', { canonicalKind: 'compliance-category-status' }),
      makeNode('e1', 'p1', { canonicalKind: 'permit-expired' }),
      makeNode('e2', 'p1', { canonicalKind: 'safety-learning', flowStage: 'epp-replacement-due' }),
      makeNode('e3', 'p1', { canonicalKind: 'brigade-resource-expired' }),
      makeNode('e4', 'p1', { canonicalKind: 'iper-corrective-action-overdue' }),
      makeNode('t1', 'p1', { canonicalKind: 'capacitacion-anual-plan' }),
      makeNode('t2', 'p1', { canonicalKind: 'training-induccion' }),
      makeNode('t3', 'p1', { canonicalKind: 'training-evacuacion' }),
      makeNode('other', 'p1', { canonicalKind: 'fire-event' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'permit-expired' }),
    ];

    expect(summarizeLegalCalendarZkNodes(nodes, 'p1')).toEqual({
      total: 12,
      auditsAndCompliance: 5,
      expiriesAndOverdue: 4,
      trainingObligations: 3,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeLegalCalendarZkNodes([], 'p1').total).toBe(0);
    expect(summarizeLegalCalendarZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
