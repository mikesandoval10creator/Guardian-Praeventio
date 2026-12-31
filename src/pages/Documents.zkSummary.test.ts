// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeDocumentsZkNodes } from './Documents';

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

describe('summarizeDocumentsZkNodes', () => {
  it('groups labor/RIOHS docs, medical record milestones and SGI procedures/matrices', () => {
    const nodes: RiskNode[] = [
      makeNode('l1', 'proj-1', { canonicalKind: 'contrato-trabajador' }),
      makeNode('l2', 'proj-1', { canonicalKind: 'finiquito-trabajador' }),
      makeNode('l3', 'proj-1', { sourceType: 'reglamento-interno' }),
      makeNode('l4', 'proj-1', { canonicalKind: 'mof-manual-organizacion-funciones' }),
      makeNode('l5', 'proj-1', { canonicalKind: 'organigrama-prevencion' }),
      makeNode('m1', 'proj-1', { canonicalKind: 'historial-medico-pre-ocupacional' }),
      makeNode('m2', 'proj-1', { canonicalKind: 'historial-medico-ocupacional' }),
      makeNode('m3', 'proj-1', { canonicalKind: 'safety-learning', flowStage: 'historial-medico-egreso' }),
      makeNode('g1', 'proj-1', { canonicalKind: 'matriz-legal-aplicable' }),
      makeNode('g2', 'proj-1', { canonicalKind: 'matriz-aspectos-ambientales' }),
      makeNode('g3', 'proj-1', { canonicalKind: 'procedimiento-trabajo-seguro' }),
      makeNode('g4', 'proj-1', { canonicalKind: 'instructivo-tarea' }),
      makeNode('g5', 'proj-1', { canonicalKind: 'estandar-operacional' }),
      makeNode('other', 'proj-1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'proj-2', { canonicalKind: 'reglamento-interno' }),
    ];

    expect(summarizeDocumentsZkNodes(nodes, 'proj-1')).toEqual({
      total: 13,
      laborRecords: 5,
      medicalRecords: 3,
      sgiGovernance: 5,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeDocumentsZkNodes([], 'proj-1').total).toBe(0);
    expect(summarizeDocumentsZkNodes([makeNode('x', 'proj-1', {})], 'proj-1').total).toBe(0);
  });
});
