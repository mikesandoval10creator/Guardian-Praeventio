// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeOfflineInspectionZkNodes } from './OfflineInspection';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.INSPECTION,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeOfflineInspectionZkNodes', () => {
  it('groups inspections/KPIs, checklists/ATS and findings/EPP with project isolation', () => {
    const nodes: RiskNode[] = [
      makeNode('i1', 'proj-1', { canonicalKind: 'inspection-pre-task' }),
      makeNode('i2', 'proj-1', { canonicalKind: 'inspection-equipment' }),
      makeNode('i3', 'proj-1', { sourceType: 'inspection-area' }),
      makeNode('i4', 'proj-1', { canonicalKind: 'kpi-cumplimiento-inspecciones' }),
      makeNode('c1', 'proj-1', { canonicalKind: 'check-list-pre-uso' }),
      makeNode('c2', 'proj-1', { canonicalKind: 'check-list-cinco-pasos' }),
      makeNode('c3', 'proj-1', { canonicalKind: 'ats-analisis-trabajo-seguro' }),
      makeNode('f1', 'proj-1', { canonicalKind: 'iper-finding' }),
      makeNode('f2', 'proj-1', { canonicalKind: 'audit-finding' }),
      makeNode('f3', 'proj-1', { canonicalKind: 'epp-inspection' }),
      makeNode('f4', 'proj-1', { canonicalKind: 'safety-learning', flowStage: 'epp-non-compliance-detected' }),
      makeNode('other', 'proj-1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'proj-2', { canonicalKind: 'inspection-area' }),
    ];

    expect(summarizeOfflineInspectionZkNodes(nodes, 'proj-1')).toEqual({
      total: 11,
      inspections: 4,
      checklists: 3,
      findingsEpp: 4,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeOfflineInspectionZkNodes([], 'proj-1').total).toBe(0);
    expect(summarizeOfflineInspectionZkNodes([makeNode('x', 'proj-1', {})], 'proj-1').total).toBe(0);
  });
});
