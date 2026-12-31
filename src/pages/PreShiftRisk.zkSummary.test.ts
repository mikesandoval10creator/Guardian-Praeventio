// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizePreShiftRiskZkNodes } from './PreShiftRisk';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.RISK,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    metadata,
  };
}

describe('summarizePreShiftRiskZkNodes', () => {
  it('groups readiness certs, occupational exams/biometrics and shift/fatigue signals', () => {
    const nodes: RiskNode[] = [
      makeNode('w1', 'p1', { canonicalKind: 'worker-profile' }),
      makeNode('w2', 'p1', { canonicalKind: 'worker-altitude-clearance' }),
      makeNode('w3', 'p1', { canonicalKind: 'worker-confined-space-clearance' }),
      makeNode('w4', 'p1', { canonicalKind: 'cert-iperc' }),
      makeNode('w5', 'p1', { canonicalKind: 'cert-altura' }),
      makeNode('w6', 'p1', { canonicalKind: 'cert-confinado' }),
      makeNode('w7', 'p1', { canonicalKind: 'cert-rigger' }),
      makeNode('w8', 'p1', { canonicalKind: 'cert-grua' }),
      makeNode('w9', 'p1', { sourceType: 'cert-soldador' }),
      makeNode('h1', 'p1', { canonicalKind: 'exam-audiometria' }),
      makeNode('h2', 'p1', { canonicalKind: 'exam-espirometria' }),
      makeNode('h3', 'p1', { canonicalKind: 'exam-vista' }),
      makeNode('h4', 'p1', { canonicalKind: 'exam-altura-geografica' }),
      makeNode('h5', 'p1', { canonicalKind: 'exam-musculo-esqueletico' }),
      makeNode('h6', 'p1', { canonicalKind: 'exam-psicosensometrico' }),
      makeNode('h7', 'p1', { canonicalKind: 'biometric-anomaly' }),
      makeNode('h8', 'p1', { canonicalKind: 'safety-learning', flowStage: 'manual-handling-load' }),
      makeNode('f1', 'p1', { canonicalKind: 'fatigue-alert' }),
      makeNode('f2', 'p1', { canonicalKind: 'worker-vacation-window' }),
      makeNode('f3', 'p1', { canonicalKind: 'worker-shift-pattern' }),
      makeNode('f4', 'p1', { canonicalKind: 'worker-overtime-alert' }),
      makeNode('f5', 'p1', { canonicalKind: 'circadian-alertness-assessment' }),
      makeNode('other', 'p1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'fatigue-alert' }),
    ];

    expect(summarizePreShiftRiskZkNodes(nodes, 'p1')).toEqual({
      total: 22,
      readinessCerts: 9,
      healthClearance: 8,
      shiftFatigue: 5,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizePreShiftRiskZkNodes([], 'p1').total).toBe(0);
    expect(summarizePreShiftRiskZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
