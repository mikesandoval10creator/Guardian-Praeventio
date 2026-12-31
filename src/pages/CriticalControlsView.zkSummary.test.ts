// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeCriticalControlsZkNodes } from './CriticalControlsView';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.CONTROL,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeCriticalControlsZkNodes', () => {
  it('groups engineering/maintenance controls, all 19 EPP barriers and compliance KPIs', () => {
    const eppKinds = [
      'epp-helmet', 'epp-harness', 'epp-respirator-half', 'epp-respirator-full',
      'epp-respirator-papr', 'epp-eye-protection', 'epp-hearing-double', 'epp-hearing-single',
      'epp-gloves-cut-A', 'epp-gloves-chemical', 'epp-boots-dielectric', 'epp-boots-steel',
      'epp-flame-retardant', 'epp-arc-flash', 'epp-hi-vis', 'epp-fall-arrest',
      'epp-exposure-pairing', 'epp-fit-test', 'epp-stockout-warning',
    ];
    const nodes: RiskNode[] = [
      makeNode('e1', 'p1', { canonicalKind: 'engineering-control' }),
      makeNode('e2', 'p1', { canonicalKind: 'bowtie-analysis' }),
      makeNode('e3', 'p1', { canonicalKind: 'permit-buceo' }),
      makeNode('e4', 'p1', { canonicalKind: 'permit-radiografia' }),
      makeNode('e5', 'p1', { canonicalKind: 'horometro-reading' }),
      makeNode('e6', 'p1', { sourceType: 'maintenance-threshold-reached' }),
      makeNode('e7', 'p1', { canonicalKind: 'safety-learning', flowStage: 'maintenance-task-completed' }),
      ...eppKinds.map((k, idx) => makeNode(`epp-${idx}`, 'p1', { canonicalKind: k })),
      makeNode('k1', 'p1', { canonicalKind: 'kpi-cumplimiento-ipercs' }),
      makeNode('k2', 'p1', { canonicalKind: 'kpi-cumplimiento-inspecciones' }),
      makeNode('k3', 'p1', { canonicalKind: 'kpi-cumplimiento-charlas' }),
      makeNode('k4', 'p1', { canonicalKind: 'auditoria-externa' }),
      makeNode('other', 'p1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'epp-helmet' }),
    ];

    expect(summarizeCriticalControlsZkNodes(nodes, 'p1')).toEqual({
      total: 30,
      engineeringControls: 7,
      eppBarriers: 19,
      complianceKpis: 4,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeCriticalControlsZkNodes([], 'p1').total).toBe(0);
    expect(summarizeCriticalControlsZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
