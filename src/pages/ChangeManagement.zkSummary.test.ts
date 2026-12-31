// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeChangeManagementZkNodes } from './ChangeManagement';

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

describe('summarizeChangeManagementZkNodes', () => {
  it('groups MOC lifecycle, SGI governance docs and compliance/inspections with project isolation', () => {
    const nodes: RiskNode[] = [
      makeNode('m1', 'p1', { canonicalKind: 'operational-change-declared' }),
      makeNode('m2', 'p1', { canonicalKind: 'apertura-faena' }),
      makeNode('m3', 'p1', { canonicalKind: 'cierre-faena' }),
      makeNode('m4', 'p1', { sourceType: 'aviso-faena-dt' }),
      makeNode('m5', 'p1', { canonicalKind: 'aviso-faena-seremi' }),
      makeNode('g1', 'p1', { canonicalKind: 'matriz-aspectos-ambientales' }),
      makeNode('g2', 'p1', { canonicalKind: 'matriz-legal-aplicable' }),
      makeNode('g3', 'p1', { canonicalKind: 'reglamento-interno' }),
      makeNode('g4', 'p1', { canonicalKind: 'mof-manual-organizacion-funciones' }),
      makeNode('g5', 'p1', { canonicalKind: 'organigrama-prevencion' }),
      makeNode('g6', 'p1', { canonicalKind: 'certificacion-iso-45001' }),
      makeNode('g7', 'p1', { canonicalKind: 'certificacion-ohsas-18001' }),
      makeNode('c1', 'p1', { canonicalKind: 'derecho-saber' }),
      makeNode('c2', 'p1', { canonicalKind: 'derecho-saber-recibido' }),
      makeNode('c3', 'p1', { canonicalKind: 'odi-obligacion-informar' }),
      makeNode('c4', 'p1', { canonicalKind: 'fiscalizacion-dt' }),
      makeNode('c5', 'p1', { canonicalKind: 'fiscalizacion-seremi' }),
      makeNode('c6', 'p1', { canonicalKind: 'fiscalizacion-sernageomin' }),
      makeNode('c7', 'p1', { canonicalKind: 'observacion-seremi' }),
      makeNode('c8', 'p1', { canonicalKind: 'safety-learning', flowStage: 'multa-recibida' }),
      makeNode('other', 'p1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'operational-change-declared' }),
    ];

    expect(summarizeChangeManagementZkNodes(nodes, 'p1')).toEqual({
      total: 20,
      mocLifecycle: 5,
      governanceDocs: 7,
      inspectionsCompliance: 8,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeChangeManagementZkNodes([], 'p1').total).toBe(0);
    expect(summarizeChangeManagementZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
