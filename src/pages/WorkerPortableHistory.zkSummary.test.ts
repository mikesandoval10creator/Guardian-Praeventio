// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeWorkerPortableHistoryZkNodes } from './WorkerPortableHistory';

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

describe('summarizeWorkerPortableHistoryZkNodes', () => {
  it('groups labor contracts, medical milestones and access credentials with project isolation', () => {
    const nodes: RiskNode[] = [
      makeNode('l1', 'proj-1', { canonicalKind: 'contrato-trabajador' }),
      makeNode('l2', 'proj-1', { canonicalKind: 'finiquito-trabajador' }),
      makeNode('l3', 'proj-1', { sourceType: 'worker-profile' }),
      makeNode('m1', 'proj-1', { canonicalKind: 'historial-medico-pre-ocupacional' }),
      makeNode('m2', 'proj-1', { canonicalKind: 'historial-medico-ocupacional' }),
      makeNode('m3', 'proj-1', { canonicalKind: 'historial-medico-egreso' }),
      makeNode('a1', 'proj-1', { canonicalKind: 'subcontractor-credential' }),
      makeNode('a2', 'proj-1', { canonicalKind: 'visitor-induction' }),
      makeNode('a3', 'proj-1', { canonicalKind: 'derecho-saber-recibido' }),
      makeNode('a4', 'proj-1', { canonicalKind: 'safety-learning', flowStage: 'odi-obligacion-informar' }),
      makeNode('other', 'proj-1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'proj-2', { canonicalKind: 'contrato-trabajador' }),
    ];

    expect(summarizeWorkerPortableHistoryZkNodes(nodes, 'proj-1')).toEqual({
      total: 10,
      laborContracts: 3,
      medicalMilestones: 3,
      accessCredentials: 4,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeWorkerPortableHistoryZkNodes([], 'proj-1').total).toBe(0);
    expect(summarizeWorkerPortableHistoryZkNodes([makeNode('x', 'proj-1', {})], 'proj-1').total).toBe(0);
  });
});
