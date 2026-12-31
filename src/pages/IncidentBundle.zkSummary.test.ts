// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeIncidentBundleZkNodes } from './IncidentBundle';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.INCIDENT,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeIncidentBundleZkNodes', () => {
  it('groups PDCA chain (with legacy aliases), statutory filings and corrective actions', () => {
    const nodes: RiskNode[] = [
      makeNode('c1', 'p1', { canonicalKind: 'incident-reported' }),
      makeNode('c2', 'p1', { canonicalKind: 'investigation-opened' }),
      makeNode('c3', 'p1', { sourceType: 'root-cause-identified' }),
      makeNode('c4', 'p1', { canonicalKind: 'incident-investigation-closed' }),
      makeNode('c5', 'p1', { canonicalKind: 'lesson-published' }),
      makeNode('s1', 'p1', { canonicalKind: 'diat' }),
      makeNode('s2', 'p1', { canonicalKind: 'diep' }),
      makeNode('s3', 'p1', { canonicalKind: 'denuncia-mutual' }),
      makeNode('s4', 'p1', { canonicalKind: 'investigacion-causa-raiz' }),
      makeNode('a1', 'p1', { canonicalKind: 'plan-accion-correctivo' }),
      makeNode('a2', 'p1', { canonicalKind: 'plan-accion-preventivo' }),
      makeNode('a3', 'p1', { canonicalKind: 'verificacion-eficacia-accion' }),
      makeNode('a4', 'p1', { canonicalKind: 'safety-learning', flowStage: 'microtraining-assigned' }),
      makeNode('a5', 'p1', { canonicalKind: 'microtraining-completed' }),
      makeNode('other', 'p1', { canonicalKind: 'norma-DS-594' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'diat' }),
    ];

    expect(summarizeIncidentBundleZkNodes(nodes, 'p1')).toEqual({
      total: 14,
      pdcaChain: 5,
      statutoryFilings: 4,
      correctiveActions: 5,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeIncidentBundleZkNodes([], 'p1').total).toBe(0);
    expect(summarizeIncidentBundleZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
