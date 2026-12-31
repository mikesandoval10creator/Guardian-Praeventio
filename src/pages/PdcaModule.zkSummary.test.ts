// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizePdcaModuleZkNodes } from './PdcaModule';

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
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    metadata,
  };
}

describe('summarizePdcaModuleZkNodes', () => {
  it('groups CAPA plans, NC/findings/RCA and ISO 45001 closure incl. lesson-published alias', () => {
    const nodes: RiskNode[] = [
      makeNode('a1', 'proj-1', { canonicalKind: 'plan-accion-correctivo' }),
      makeNode('a2', 'proj-1', { canonicalKind: 'plan-accion-preventivo' }),
      makeNode('a3', 'proj-1', { sourceType: 'verificacion-eficacia-accion' }),
      makeNode('a4', 'proj-1', { canonicalKind: 'iper-corrective-action-overdue' }),
      makeNode('n1', 'proj-1', { canonicalKind: 'audit-non-conformity' }),
      makeNode('n2', 'proj-1', { canonicalKind: 'audit-finding' }),
      makeNode('n3', 'proj-1', { canonicalKind: 'audit-observation' }),
      makeNode('n4', 'proj-1', { canonicalKind: 'investigacion-causa-raiz' }),
      makeNode('n5', 'proj-1', { canonicalKind: 'root-cause-identified' }),
      makeNode('c1', 'proj-1', { canonicalKind: 'incident-investigation-closed' }),
      makeNode('c2', 'proj-1', { canonicalKind: 'lesson-published' }),
      makeNode('c3', 'proj-1', { canonicalKind: 'annual-sgi-review' }),
      makeNode('c4', 'proj-1', { canonicalKind: 'safety-learning', flowStage: 'norma-ISO-45001-Cap-10' }),
      makeNode('other', 'proj-1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'proj-2', { canonicalKind: 'plan-accion-correctivo' }),
    ];

    expect(summarizePdcaModuleZkNodes(nodes, 'proj-1')).toEqual({
      total: 13,
      capaPlans: 4,
      nonConformities: 5,
      learningClosure: 4,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizePdcaModuleZkNodes([], 'proj-1').total).toBe(0);
    expect(summarizePdcaModuleZkNodes([makeNode('x', 'proj-1', {})], 'proj-1').total).toBe(0);
  });
});
