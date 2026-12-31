// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeRootCauseZkNodes } from './RootCauseInvestigation';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.FINDING,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeRootCauseZkNodes', () => {
  it('groups RCA investigations (incl. investigation-opened alias), CAPA/audit and incident origins', () => {
    const nodes: RiskNode[] = [
      makeNode('r1', 'p1', { canonicalKind: 'investigacion-causa-raiz' }),
      makeNode('r2', 'p1', { canonicalKind: 'root-cause-identified' }),
      makeNode('r3', 'p1', { canonicalKind: 'investigation-opened' }),
      makeNode('r4', 'p1', { canonicalKind: 'safety-learning', flowStage: 'incident-investigation-closed' }),
      makeNode('c1', 'p1', { canonicalKind: 'plan-accion-correctivo' }),
      makeNode('c2', 'p1', { canonicalKind: 'plan-accion-preventivo' }),
      makeNode('c3', 'p1', { sourceType: 'verificacion-eficacia-accion' }),
      makeNode('c4', 'p1', { canonicalKind: 'audit-finding' }),
      makeNode('c5', 'p1', { canonicalKind: 'audit-non-conformity' }),
      makeNode('c6', 'p1', { canonicalKind: 'audit-observation' }),
      makeNode('i1', 'p1', { canonicalKind: 'incident-reported' }),
      makeNode('i2', 'p1', { canonicalKind: 'near-miss' }),
      makeNode('i3', 'p1', { canonicalKind: 'lost-time-injury' }),
      makeNode('i4', 'p1', { canonicalKind: 'fatality' }),
      makeNode('i5', 'p1', { canonicalKind: 'odor-anomaly-report' }),
      makeNode('other', 'p1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'investigacion-causa-raiz' }),
    ];

    expect(summarizeRootCauseZkNodes(nodes, 'p1')).toEqual({
      total: 15,
      investigations: 4,
      capaAudit: 6,
      incidents: 5,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeRootCauseZkNodes([], 'p1').total).toBe(0);
    expect(summarizeRootCauseZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
