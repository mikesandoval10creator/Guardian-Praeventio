// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeSafetyMetricsZkNodes } from './SafetyMetrics';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.REPORT,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    metadata,
  };
}

describe('summarizeSafetyMetricsZkNodes', () => {
  it('groups KPI rates/DIAT-DIEP, Mutual/SUSESO reports and compliance indicators', () => {
    const nodes: RiskNode[] = [
      makeNode('k1', 'proj-1', { canonicalKind: 'kpi-tasa-frecuencia' }),
      makeNode('k2', 'proj-1', { canonicalKind: 'kpi-tasa-gravedad' }),
      makeNode('k3', 'proj-1', { sourceType: 'kpi-tasa-accidentabilidad' }),
      makeNode('k4', 'proj-1', { canonicalKind: 'diat' }),
      makeNode('k5', 'proj-1', { canonicalKind: 'diep' }),
      makeNode('m1', 'proj-1', { canonicalKind: 'mutual-rate-cotizacion' }),
      makeNode('m2', 'proj-1', { canonicalKind: 'denuncia-mutual' }),
      makeNode('m3', 'proj-1', { canonicalKind: 'reporte-mensual-mutual' }),
      makeNode('m4', 'proj-1', { canonicalKind: 'reporte-anual-superintendencia' }),
      makeNode('c1', 'proj-1', { canonicalKind: 'kpi-cumplimiento-ipercs' }),
      makeNode('c2', 'proj-1', { canonicalKind: 'kpi-cumplimiento-charlas' }),
      makeNode('c3', 'proj-1', { canonicalKind: 'kpi-cumplimiento-inspecciones' }),
      makeNode('c4', 'proj-1', { canonicalKind: 'safety-learning', flowStage: 'compliance-category-status' }),
      makeNode('c5', 'proj-1', { canonicalKind: 'weekly-digest-snapshot' }),
      makeNode('other', 'proj-1', { canonicalKind: 'seismic-event' }),
      makeNode('other-proj', 'proj-2', { canonicalKind: 'kpi-tasa-frecuencia' }),
    ];

    expect(summarizeSafetyMetricsZkNodes(nodes, 'proj-1')).toEqual({
      total: 14,
      kpiRates: 5,
      mutualReports: 4,
      complianceIndicators: 5,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeSafetyMetricsZkNodes([], 'proj-1').total).toBe(0);
    expect(summarizeSafetyMetricsZkNodes([makeNode('x', 'proj-1', {})], 'proj-1').total).toBe(0);
  });
});
